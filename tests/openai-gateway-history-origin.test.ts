import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Response as ExpressResponse } from 'express';
import {
  createHistoryRecorder,
  readHistoryOrigins,
} from '../src/features/openai-gateway/history-origin';
import {
  readFailure,
  relayResponse,
  type RelayResult,
} from '../src/features/openai-gateway/proxy-response';
import { KHKernel } from '../src/kernel';
import { digest } from '../src/kernel/crypto';

test('encrypted history origins survive restart, retain conflicting attestations and isolate devices', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kh-history-origin-'));
  let kernel = new KHKernel(dir);
  t.after(async () => {
    await kernel.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const db = kernel.ctx.db;
  const device = { userId: 'owner', deviceId: 'laptop' };
  const bearer = 'fixture-bearer';
  db.run(
    "INSERT INTO users(id,username,display_name,password_hash,role) VALUES('owner','u','U','stub','admin')",
  );
  for (const id of ['laptop', 'desktop'])
    db.run(
      "INSERT INTO openai_gateway_keys(id,user_id,name,prefix,key_hash,created_at) VALUES(?,'owner',?,'fixture',?,0)",
      id,
      id,
      digest(id),
    );
  const issuer = {
    id: 'first',
    encrypted_key: 'fixture-vault-key',
    organization: '',
    project: '',
    region: '',
  };
  const reasoning = { type: 'reasoning', encrypted_content: 'fixture-ciphertext' };
  const record = createHistoryRecorder(db, device, bearer, issuer);
  record([reasoning]);
  record([reasoning]);
  const nested = {
    type: 'agent_message',
    content: [{ type: 'encrypted_content', encrypted_content: 'fixture-nested' }],
  };
  createHistoryRecorder(db, device, bearer, { ...issuer, encrypted_key: 'fixture-rotated' })([
    reasoning,
    nested,
  ]);
  const persisted = db.all('SELECT * FROM openai_gateway_history_origins');
  assert.equal(persisted.length, 3);
  for (const secret of [
    bearer,
    reasoning.encrypted_content,
    nested.content[0].encrypted_content,
    issuer.encrypted_key,
  ])
    assert.ok(!JSON.stringify(persisted).includes(secret));
  await kernel.stop();
  kernel = new KHKernel(dir);
  const read = (items: unknown[], dev = device, token = bearer) =>
    readHistoryOrigins(kernel.ctx.db, dev, token, items);
  const unknown = { encrypted_content: 'unseen' };
  const matched = read([reasoning, nested, unknown, unknown]);
  assert.equal(matched.unknown, 1);
  assert.deepEqual(
    matched.origins.map((o) => o.credentialHash).sort(),
    [digest(issuer.encrypted_key), digest('fixture-rotated')].sort(),
  );
  for (const dev of [
    { ...device, deviceId: 'desktop' },
    { ...device, userId: 'other' },
  ])
    assert.deepEqual(read([reasoning, nested], dev), { origins: [], unknown: 2 });
  assert.equal(read([reasoning], device, 'other-bearer').unknown, 1);
  kernel.ctx.db.run('UPDATE openai_gateway_history_origins SET expires_at=1');
  assert.deepEqual(read([reasoning, nested]), { origins: [], unknown: 2 });
  kernel.ctx.db.run("DELETE FROM openai_gateway_keys WHERE id='laptop'");
  createHistoryRecorder(kernel.ctx.db, device, bearer, issuer)([reasoning]);
  assert.equal(kernel.ctx.db.all('SELECT * FROM openai_gateway_history_origins').length, 0);
});

test('legacy session bindings require an unchanged key and an identifiable successful Responses attempt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kh-history-migration-'));
  let kernel = new KHKernel(dir);
  t.after(async () => {
    await kernel.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const db = kernel.ctx.db;
  const change = Date.now();
  db.connection.exec(`ALTER TABLE openai_gateway_bindings DROP COLUMN credential_hash;
    ALTER TABLE openai_gateway_bindings DROP COLUMN history_mixed;
    INSERT INTO users(id,username,display_name,password_hash,role) VALUES('owner','owner','Owner','stub','admin');`);
  db.run(
    "INSERT INTO openai_gateway_upstreams(id,user_id,name,encrypted_key,created_at,updated_at) VALUES('issuer','owner','fixture','cipher',?,?)",
    change,
    change,
  );
  for (const [index, [label, status, endpoint]] of [
    ['older', 'complete', 'responses'],
    ['current', 'complete', 'responses'],
    ['failed', 'error', 'responses'],
    ['cancelled', 'cancelled', 'responses'],
    ['chat', 'complete', 'chat/completions'],
    ['missing', '', 'responses'],
    ['ambiguous', 'complete', 'responses'],
  ].entries()) {
    const time = change - 1 + index;
    db.run(
      "INSERT INTO openai_gateway_bindings(user_id,device_id,model,session_hash,upstream_id,expires_at) VALUES('owner','dev','model',?,'issuer',?)",
      label,
      time + 86400000,
    );
    for (let n = 0; status && n < (label === 'ambiguous' ? 2 : 1); n++)
      db.run(
        `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
        organization,project,model,endpoint,started_at,ended_at,status)
        VALUES(?,?,1,'owner','dev','issuer','','','model',?,?,?,?)`,
        label + n,
        label + n,
        endpoint,
        time,
        time + 1,
        status,
      );
  }
  await kernel.stop();
  kernel = new KHKernel(dir);
  const versions = kernel.ctx.db.all<{ session_hash: string; credential_hash: string | null }>(
    'SELECT session_hash,credential_hash FROM openai_gateway_bindings',
  );
  assert.deepEqual(
    Object.fromEntries(versions.map((row) => [row.session_hash, row.credential_hash])),
    {
      older: null,
      current: digest('cipher'),
      failed: null,
      cancelled: null,
      chat: null,
      missing: null,
      ambiguous: null,
    },
  );
  assert.equal(
    kernel.ctx.db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM openai_gateway_bindings WHERE history_mixed=0',
    )?.count,
    versions.length,
  );
});

test('rejected, failed and empty interrupted responses never confirm the dispatched key', async () => {
  const events: string[] = [];
  const result = (): RelayResult => ({
    usage: null,
    cachedInputTokens: null,
    status: 'error',
    onAcceptedOutput: () => {
      events.push('accept');
    },
  });
  const downstream = {
    status() {
      return this;
    },
    type() {
      return this;
    },
    set() {
      return this;
    },
    flushHeaders() {},
    write() {
      events.push('write');
      return true;
    },
    end() {},
    json() {
      events.push('json');
    },
  } as unknown as ExpressResponse;
  const signal = new AbortController().signal;
  const sse = (...frames: object[]) =>
    new Response(frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  const failure = { error: { code: 'insufficient_quota' } };
  await readFailure(Response.json(failure, { status: 429 }), result());
  await assert.rejects(relayResponse(Response.json(failure), downstream, result(), signal, true));
  await relayResponse(
    sse({ type: 'response.failed', response: failure }),
    downstream,
    result(),
    signal,
    true,
  );
  await assert.rejects(
    relayResponse(
      sse({
        type: 'response.output_item.added',
        item: { type: 'reasoning', encrypted_content: null },
      }),
      downstream,
      result(),
      signal,
      true,
    ),
  );
  assert.ok(!events.includes('accept'));
  events.length = 0;
  const completed = { type: 'response.completed', response: { status: 'completed', output: [] } };
  await relayResponse(
    sse({ type: 'response.output_item.done', item: { type: 'message', content: [] } }, completed),
    downstream,
    result(),
    signal,
    true,
  );
  assert.deepEqual(events, ['accept', 'write', 'write']);
  events.length = 0;
  await relayResponse(Response.json(completed.response), downstream, result(), signal, true);
  assert.deepEqual(events, ['accept', 'json']);
});
