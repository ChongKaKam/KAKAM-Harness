import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server/app';
import { estimateGatewayReservation } from '../src/features/openai-gateway/gateway-pricing';
import type { GatewayPoolReport } from '../src/features/openai-gateway/dashboard-types';
import { gatewayDeadline } from '../src/features/openai-gateway/proxy';
import { setTimeout as delay } from 'node:timers/promises';

const direct = globalThis.fetch;
const model = 'gpt-pool-test';
const body = { model, input: 'hello', max_output_tokens: 10 };
const usage = {
  input_tokens: 100,
  output_tokens: 10,
  total_tokens: 110,
  input_tokens_details: {
    cached_tokens: 40,
    cache_write_tokens: 40,
    cache_write_tokens_details: { ttl_30m_tokens: 30, ttl_12h_tokens: 10 },
  },
};
const completed = () => Response.json({ status: 'completed', model, usage });
const reject = (code: string, status = 429, headers?: HeadersInit) =>
  Response.json({ error: { code, message: 'private upstream detail' } }, { status, headers });
const admin = '/admin/openai-gateway';
const calls: Request[] = [];
let respond: (req: Request) => Response | Promise<Response>;
let app: Awaited<ReturnType<typeof createApp>>;
let server: ReturnType<typeof createServer>;
let base: string, cookie: string, owner: string, dir: string;

function request(
  path: string,
  headers: Record<string, string>,
  payload?: object,
  method = payload ? 'POST' : 'GET',
) {
  return direct(base + '/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: payload && JSON.stringify(payload),
    signal: AbortSignal.timeout(6000),
  });
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kh-key-pool-'));
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    calls.push(req);
    return respond(req);
  };
  app = await createApp({
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    secret: 'pool-test-secret-with-at-least-32-characters',
    secureCookies: false,
    trustProxy: 0,
  });
  server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const response = await request(
    '/auth/register',
    {},
    { email: 'pool@example.test', displayName: 'owner', password: 'demo' },
  );
  cookie = response.headers.get('set-cookie')!.split(';')[0];
  owner = (await response.json()).user.id;
  app.kernel.ctx.db.run(
    `INSERT INTO openai_gateway_prices(id,user_id,model,tier,threshold_tokens,effective_at,rates_json)
    VALUES(?,?,?,'default',0,0,?)`,
    randomUUID(),
    owner,
    model,
    JSON.stringify({ input: 2, cached: 1, output: 3, write30m: 4, write12h: 5 }),
  );
});
after(async () => {
  globalThis.fetch = direct;
  if (server) {
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections();
    await closed;
  }
  if (app) await app.kernel.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function fixture(...configs: Record<string, unknown>[]) {
  const routeGroup = randomUUID();
  const keys: { id: string; name: string; apiKey: string }[] = [];
  for (const [index, extra] of configs.entries()) {
    const name = routeGroup + '-' + index;
    const apiKey = 'fixture-' + name;
    const response = await request(
      admin + '/upstreams',
      { cookie },
      { name, apiKey, routeGroup, ...extra },
    );
    assert.equal(response.status, 201);
    keys.push({ id: (await response.json()).id, name, apiKey });
  }
  const issued = await request(admin + '/keys', { cookie }, { name: routeGroup, routeGroup });
  const token = (await issued.json()).key;
  assert.equal(issued.status, 201);
  const auth = { authorization: 'Bearer ' + token };
  const pool = await (await request(admin + '/pool', { cookie })).json();
  const deviceId = pool.devices.find((d: { name: string }) => d.name === routeGroup).id;
  return {
    keys,
    auth,
    deviceId,
    routeGroup,
    generate: (headers: Record<string, string> = {}, payload: object = body) =>
      request('/openai/v1/responses', { ...auth, ...headers }, payload),
  };
}
function attempts(deviceId: string) {
  return app.kernel.ctx.db.all<{
    upstream_id: string;
    request_id: string;
    attempt_no: number;
    cost_micros: number | null;
    cost_state: string;
    status: string;
    reserved_micros: number;
    error_code: string | null;
    http_status: number | null;
  }>('SELECT * FROM openai_gateway_attempts WHERE device_id=? ORDER BY rowid', deviceId);
}

async function report(days = 7): Promise<GatewayPoolReport> {
  return (await (await request(admin + '/dashboard?days=' + days, { cookie })).json()).pool;
}

test('device re-pinning, idle devices and out-of-range calls remain visible on their actual upstream', async () => {
  const { generate, keys, routeGroup, deviceId } = await fixture({}, {});
  const pin = (fixedUpstreamId: string) =>
    request(
      admin + '/keys/' + deviceId + '/route',
      { cookie },
      { routeGroup, fixedUpstreamId },
      'PATCH',
    );
  respond = completed;
  assert.equal((await pin(keys[0].id)).status, 200);
  const first = await generate();
  assert.equal(first.status, 200);
  const older = Date.now() - 15 * 86400000;
  app.kernel.ctx.db.run(
    'UPDATE openai_gateway_attempts SET started_at=?,ended_at=? WHERE device_id=?',
    older,
    older,
    deviceId,
  );
  app.kernel.ctx.db.run(
    'UPDATE usage SET created_at=? WHERE id IN (SELECT usage_id FROM openai_gateway_attempts WHERE device_id=?)',
    new Date(older).toISOString(),
    deviceId,
  );
  assert.equal((await pin(keys[1].id)).status, 200);
  const idle = routeGroup + '-idle';
  assert.equal(
    (
      await request(
        admin + '/keys',
        { cookie },
        { name: idle, routeGroup, fixedUpstreamId: keys[0].id },
      )
    ).status,
    201,
  );
  const before = await report();
  const old = before.keys.find((k) => k.id === keys[0].id)!;
  assert.deepEqual(
    [old.calls, old.costUsd, old.lifetimeCalls, old.lifetimeCostUsd, old.lastUsedAt],
    [0, null, 1, 0.00028, older],
  );
  const previous = before.deviceActivity.find((d) => d.id === deviceId)!;
  assert.deepEqual(
    [
      previous.fixedUpstreamId,
      previous.lastUpstreamId,
      previous.lastDispatchAt,
      previous.calls,
      previous.lifetimeCalls,
    ],
    [keys[1].id, keys[0].id, older, 0, 1],
  );
  assert.equal(before.deviceActivity.find((d) => d.name === idle)?.lifetimeCalls, 0);
  const second = await generate();
  assert.equal(second.status, 200);
  const after = await report(30);
  const device = after.deviceActivity.find((d) => d.id === deviceId)!;
  assert.deepEqual([device.lastUpstreamId, device.calls, device.costUsd], [keys[1].id, 2, 0.00056]);
  assert.deepEqual(
    keys.map((k) => after.keys.find((v) => v.id === k.id)?.costUsd),
    [0.00028, 0.00028],
  );
  const recent = after.recentAttempts.filter((row) => row.deviceId === deviceId);
  assert.deepEqual(
    recent.map((r) => [r.upstreamId, r.costUsd, r.totalTokens, r.requestId]),
    [
      [keys[1].id, 0.00028, 110, second.headers.get('x-drift-request-id')],
      [keys[0].id, 0.00028, 110, first.headers.get('x-drift-request-id')],
    ],
  );
});

test('the local status receipt and preflight refusals are visible without creating usage or contacting OpenAI', async () => {
  const { auth, keys, generate, deviceId, routeGroup } = await fixture({});
  const fixedUpstreamId = keys[0].id;
  assert.equal(
    (
      await request(
        admin + '/keys/' + deviceId + '/route',
        { cookie },
        { routeGroup, fixedUpstreamId },
        'PATCH',
      )
    ).status,
    200,
  );
  const start = calls.length;
  const check = '/openai/v1/drift/status';
  assert.equal((await request(check, { cookie })).status, 401);
  const response = await request(check, auth);
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.deepEqual(receipt, {
    deviceRef: deviceId.slice(0, 8),
    upstreamRef: fixedUpstreamId.slice(0, 8),
    status: 'ready',
  });
  const activity = async () => (await report()).deviceActivity.find((d) => d.id === deviceId)!;
  assert.ok((await activity()).checkedAt);
  const malformed = await direct(base + '/api/openai/v1/responses', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: '{[invalid',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await activity()).blockReason, 'invalid_body');
  const wrongType = await direct(base + '/api/openai/v1/responses', {
    method: 'POST',
    headers: auth,
    body: 'text',
  });
  assert.equal(wrongType.status, 415);
  assert.equal((await activity()).blockReason, 'invalid_content_type');
  const sensitive = 'do-not-store-' + randomUUID();
  assert.equal((await generate({}, { ...body, input: sensitive, store: true })).status, 400);
  assert.equal((await activity()).blockReason, 'invalid_request');
  assert.equal((await request('/openai/v1/responses/compact', auth, body)).status, 404);
  assert.equal((await activity()).blockReason, 'unsupported_endpoint');
  app.kernel.ctx.db.run(
    "UPDATE openai_gateway_upstreams SET state='exhausted' WHERE id=?",
    fixedUpstreamId,
  );
  assert.equal((await (await request(check, auth)).json()).status, 'exhausted');
  assert.equal((await generate()).status, 503);
  const row = await activity();
  assert.ok(row.blockedAt);
  assert.deepEqual(
    [row.blockReason, row.blockStatus, row.lastDispatchAt, row.lifetimeCalls],
    ['exhausted', 503, null, 0],
  );
  assert.equal(calls.length, start);
  assert.equal(attempts(deviceId).length, 0);
  const stored = JSON.stringify(
    app.kernel.ctx.db.all(
      'SELECT * FROM openai_gateway_device_activity WHERE device_id=?',
      deviceId,
    ),
  );
  for (const secret of [sensitive, auth.authorization.slice(7), keys[0].apiKey])
    assert.ok(!stored.includes(secret));
  assert.equal((await request(admin + '/keys/' + deviceId, { cookie }, {}, 'DELETE')).status, 200);
  assert.equal((await request(check, auth)).status, 401);
  assert.equal(await activity(), undefined);
  assert.equal(
    app.kernel.ctx.db.all(
      'SELECT * FROM openai_gateway_device_activity WHERE device_id=?',
      deviceId,
    ).length,
    0,
  );
});

test('only live work reserves a warning budget, missing usage is separate and paid calls settle automatically', async () => {
  const { keys, generate, deviceId } = await fixture({ monthlyBudgetUsd: 1 });
  const summary = async () => (await report()).keys.find((k) => k.id === keys[0].id)!;
  let notify!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  respond = async () => {
    notify();
    await release;
    throw new Error('disconnected');
  };
  const running = generate();
  await started;
  try {
    const pending = await summary();
    assert.equal(pending.pendingCalls, 1);
    assert.ok(pending.reservedUsd > 0);
    assert.equal(pending.lifetimeCostUsd, null);
  } finally {
    finish();
    await running;
  }
  const missing = await summary();
  assert.deepEqual(
    [
      missing.reservedUsd,
      missing.pendingCalls,
      missing.monthIncompleteCalls,
      missing.monthCostUsd,
      missing.remainingBudgetUsd,
    ],
    [0, 0, 1, null, 1],
  );
  assert.ok(missing.uncertainUsd > 0);
  assert.equal(attempts(deviceId)[0].cost_micros, null);
  respond = completed;
  assert.equal((await generate()).status, 200);
  const settled = await summary();
  assert.deepEqual(
    [settled.costUsd, settled.lifetimeCostUsd, settled.remainingBudgetUsd, settled.reservedUsd],
    [0.00028, 0.00028, 0.99972, 0],
  );
});

test('an explicit initial SSE quota rejection releases every hold and tries each eligible key once', async () => {
  const { generate, deviceId } = await fixture({}, {});
  respond = () =>
    new Response('data: {"type":"error","code":"credit_balance_exhausted"}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  const result = await generate({}, { ...body, stream: true });
  await result.text();
  assert.deepEqual(
    attempts(deviceId).map((row) => [
      row.status,
      row.cost_state,
      row.cost_micros,
      row.reserved_micros,
    ]),
    Array(2).fill(['error', 'rejected', 0, 0]),
  );
});

test('upstream progress renews the idle deadline but cannot bypass the absolute cap or restart a stopped timer', async () => {
  const idle = gatewayDeadline(250, 1600);
  const active = gatewayDeadline(250, 800);
  const stopped = gatewayDeadline(100, 200);
  stopped.stop();
  const heartbeat = setInterval(active.progress, 40);
  try {
    await delay(465);
    assert.equal(idle.signal.aborted, true);
    assert.equal(active.signal.aborted, false);
    assert.equal(stopped.signal.aborted, false);
    await delay(450);
    assert.equal(active.signal.aborted, true);
    assert.equal(active.signal.reason.status, 504);
  } finally {
    clearInterval(heartbeat);
    idle.stop();
    active.stop();
  }
});

test('receipt and cost persist even if cancelling a completed SSE reader never resolves', async () => {
  const { deviceId, generate } = await fixture({});
  let unblock!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  respond = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          const data = JSON.stringify({
            type: 'response.completed',
            response: { status: 'completed', usage, model },
          });
          controller.enqueue(new TextEncoder().encode('data: ' + data + '\n\n'));
        },
        cancel() {
          return cleanup;
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  try {
    const result = await generate({}, { ...body, stream: true });
    await result.text();
    assert.deepEqual(
      attempts(deviceId).map((a) => [a.cost_state, a.cost_micros]),
      [['estimated', 280]],
    );
  } finally {
    unblock();
  }
});

test('an independent key balance follows dispatches across months without absorbing other keys or scope changes', async () => {
  const { keys, routeGroup, deviceId, generate } = await fixture({}, {});
  const path = admin + '/upstreams/' + keys[0].id;
  const balance = (value: number | null, confirmedAt?: number) =>
    request(path + '/balance', { cookie }, { balanceUsd: value, confirmedAt }, 'PUT');
  const account = async () => (await report()).keys.find((k) => k.id === keys[0].id)!;
  assert.equal((await balance(10, Date.now() + 60_000)).status, 400);
  assert.equal((await balance(10, Date.now() - 65 * 86400000)).status, 200);
  respond = completed;
  for (const k of keys) {
    assert.equal(
      (
        await request(
          admin + '/keys/' + deviceId + '/route',
          { cookie },
          { routeGroup, fixedUpstreamId: k.id },
          'PATCH',
        )
      ).status,
      200,
    );
    assert.equal((await generate()).status, 200);
  }
  const older = Date.now() - 40 * 86400000;
  app.kernel.ctx.db.run(
    'UPDATE openai_gateway_attempts SET started_at=?,ended_at=? WHERE upstream_id=?',
    older,
    older,
    keys[0].id,
  );
  const settled = await account();
  assert.deepEqual(
    [settled.balanceUsd, settled.estimatedRemainingUsd, settled.monthCostUsd],
    [10, 9.99972, null],
  );
  assert.equal((await balance(3)).status, 200);
  assert.equal((await account()).estimatedRemainingUsd, 3);
  assert.equal((await balance(null)).status, 200);
  assert.equal((await account()).estimatedRemainingUsd, null);
  assert.equal((await balance(10)).status, 200);
  assert.equal(
    (await request(path, { cookie }, { apiKey: 'fixture-replacement-' + routeGroup }, 'PATCH'))
      .status,
    200,
  );
  assert.equal((await account()).estimatedRemainingUsd, null);
  assert.equal((await account()).lifetimeCostUsd, 0.00028);
  assert.equal((await balance(6)).status, 200);
  assert.equal(
    (await request(path, { cookie }, { organization: 'org-shared' }, 'PATCH')).status,
    200,
  );
  assert.equal((await balance(10)).status, 409);
  assert.equal((await account()).estimatedRemainingUsd, null);
});

test('sticky sessions retain the upstream, distribute new conversations and keep cache parameters and scope private', async () => {
  const { keys, generate, deviceId } = await fixture({ weight: 2 }, {});
  const marker = 'private-thread-' + randomUUID();
  const start = calls.length;
  respond = completed;
  for (const thread of [marker, marker, randomUUID()])
    assert.equal(
      (await generate({ 'thread-id': thread }, { ...body, prompt_cache_key: 'local-cache-key' }))
        .status,
      200,
    );
  const sent = calls.slice(start);
  assert.deepEqual(
    sent.map((r) => r.headers.get('authorization')),
    [keys[0], keys[0], keys[1]].map((k) => 'Bearer ' + k.apiKey),
  );
  for (const req of sent) {
    assert.equal(req.headers.get('thread-id'), null);
    assert.equal((await req.json()).prompt_cache_key, 'local-cache-key');
  }
  const bindings = app.kernel.ctx.db.all<{ session_hash: string }>(
    'SELECT * FROM openai_gateway_bindings WHERE device_id=?',
    deviceId,
  );
  assert.equal(bindings.length, 2);
  assert.match(bindings[0].session_hash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(bindings).includes(marker));
  const rows = attempts(deviceId);
  // 20 plain * 2, 40 reads * 1, 30 short writes * 4, 10 long writes * 5, 10 output * 3.
  assert.deepEqual(
    rows.map((r) => [r.cost_state, r.cost_micros, r.reserved_micros]),
    Array(3).fill(['estimated', 280, 0]),
  );
});

test('a prepaid balance rejection exhausts the entire organization, and one logical request can succeed on independent funds', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-a', project: 'proj-one', weight: 4 },
    { organization: 'org-a', project: 'proj-two', weight: 2 },
    { organization: 'org-b', project: 'proj-three' },
  );
  const start = calls.length;
  respond = (req) =>
    req.headers.get('authorization') === 'Bearer ' + keys[0].apiKey
      ? reject('credit_balance_exhausted')
      : completed();
  const response = await generate({ 'thread-id': 'switch-me', 'openai-organization': 'spoofed' });
  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.slice(start).map((r) => r.headers.get('OpenAI-Organization')),
    ['org-a', 'org-b'],
  );
  const rows = attempts(deviceId);
  assert.deepEqual(
    rows.map((r) => [r.attempt_no, r.upstream_id, r.status, r.cost_state, r.error_code]),
    [
      [1, keys[0].id, 'error', 'rejected', 'credit_balance_exhausted'],
      [2, keys[2].id, 'complete', 'estimated', null],
    ],
  );
  assert.equal(rows[0].request_id, rows[1].request_id);
  assert.equal(rows[0].reserved_micros, 0);
  assert.equal(rows[0].cost_micros, 0);
  assert.equal(
    app.kernel.ctx.db.get<{ state: string }>(
      'SELECT state FROM openai_gateway_upstreams WHERE id=?',
      keys[1].id,
    )!.state,
    'exhausted',
  );
});

test('a project limit skips siblings in that project and preserves capacity in independent projects', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-project-case', project: 'proj-1', weight: 4 },
    { organization: 'org-project-case', project: 'proj-1', weight: 2 },
    { organization: 'org-project-case', project: 'proj-2' },
  );
  respond = (req) =>
    req.headers.get('authorization') === 'Bearer ' + keys[0].apiKey
      ? reject('project_spend_limit_exceeded')
      : completed();
  assert.equal((await generate()).status, 200);
  assert.deepEqual(
    attempts(deviceId).map((r) => r.upstream_id),
    [keys[0].id, keys[2].id],
  );
});

test('a delayed project error cannot narrow a concurrent organization-wide rejection', async () => {
  const organization = 'org-concurrent-quota';
  const { generate } = await fixture(
    { organization, project: 'p1', resetDay: 15 },
    { organization, project: 'p2', resetDay: 20 },
  );
  let hold!: (response: Response) => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    started = resolve;
  });
  respond = () =>
    new Promise<Response>((resolve) => {
      hold = resolve;
      started();
    });
  const first = generate();
  await pending;
  respond = () => reject('insufficient_quota');
  try {
    assert.equal((await generate()).status, 429);
  } finally {
    hold(reject('project_spend_limit_exceeded'));
  }
  assert.equal((await first).status, 429);
  const blocks = app.kernel.ctx.db.all<{ state_reason: string }>(
    "SELECT state_reason FROM openai_gateway_upstreams WHERE organization=? AND state='exhausted'",
    organization,
  );
  assert.deepEqual(
    blocks.map((b) => b.state_reason),
    ['insufficient_quota', 'insufficient_quota'],
  );
});

test('unscoped credentials try every eligible alternative once on explicit quota errors', async () => {
  const { generate, deviceId } = await fixture({}, {}, {});
  const start = calls.length;
  respond = () => reject('insufficient_quota');
  const response = await generate();
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'insufficient_quota');
  assert.equal(calls.length - start, 3);
  assert.equal(new Set(attempts(deviceId).map((r) => r.upstream_id)).size, 3);
});

test('rate limits cool the shared organization and a started stream never replays on another key', async () => {
  const { generate, deviceId } = await fixture(
    { organization: 'org-throttle' },
    { organization: 'org-throttle' },
  );
  respond = () => reject('rate_limit_exceeded', 429, { 'retry-after': '10' });
  const start = calls.length;
  assert.equal((await generate()).status, 429);
  const again = await generate();
  assert.equal(again.status, 429);
  assert.ok(Number(again.headers.get('retry-after')) >= 1);
  assert.equal(calls.length - start, 1);
  assert.equal(attempts(deviceId).length, 1);
  const next = await fixture({}, {});
  respond = () =>
    new Response(
      'data: ' +
        JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' }) +
        '\n\n' +
        'data: ' +
        JSON.stringify({
          type: 'response.failed',
          response: { error: { code: 'insufficient_quota' } },
        }) +
        '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  const streamed = await next.generate({}, { ...body, stream: true });
  assert.equal(streamed.status, 200);
  assert.match(await streamed.text(), /partial/);
  const rows = attempts(next.deviceId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'error');
  assert.equal(rows[0].cost_state, 'unknown');
  assert.ok(rows[0].reserved_micros > 0);
  assert.equal(rows[0].error_code, 'insufficient_quota');
  respond = completed;
  assert.equal((await next.generate()).status, 200);
  assert.notEqual(attempts(next.deviceId).at(-1)!.upstream_id, rows[0].upstream_id);
});

test('neither an opaque project history nor a region boundary may cross on fallback', async () => {
  for (const kind of ['project', 'region'] as const) {
    const { generate, deviceId } = await fixture(
      { organization: 'org-opaque-' + kind, project: 'proj-1', region: 'eu', weight: 2 },
      {
        organization: 'org-opaque-' + kind,
        project: 'proj-2',
        region: kind === 'region' ? 'us' : 'eu',
      },
    );
    const headers = { 'thread-id': 'origin' };
    respond = completed;
    assert.equal((await generate(headers)).status, 200);
    respond = () => reject('project_spend_limit_exceeded');
    const input =
      kind === 'project'
        ? [{ type: 'reasoning', summary: [], encrypted_content: 'opaque' }]
        : 'follow up';
    const response = await generate(headers, { ...body, input });
    assert.equal(response.status, 429);
    assert.equal(attempts(deviceId).length, 2);
  }
});

test('device routes and model catalog restrict what a fixed device can discover or dispatch', async () => {
  const { keys, auth, deviceId, routeGroup } = await fixture(
    { models: [model] },
    { models: ['other'] },
  );
  const start = calls.length;
  respond = () =>
    Response.json({
      object: 'list',
      data: [{ id: model }, { id: 'other' }, { id: 'not-allowed' }],
    });
  assert.deepEqual((await (await request('/openai/v1/models', auth)).json()).data, [
    { id: model },
    { id: 'other' },
  ]);
  assert.equal(
    (
      await request(
        admin + '/keys/' + deviceId + '/route',
        { cookie },
        { routeGroup, fixedUpstreamId: keys[0].id },
        'PATCH',
      )
    ).status,
    200,
  );
  assert.deepEqual((await (await request('/openai/v1/models', auth)).json()).data, [{ id: model }]);
  assert.equal(
    (await request('/openai/v1/responses', auth, { ...body, model: 'other' })).status,
    404,
  );
  respond = () => reject('insufficient_quota');
  assert.equal((await request('/openai/v1/responses', auth, body)).status, 429);
  assert.equal(calls.length - start, 4);
  assert.deepEqual(
    attempts(deviceId).map((r) => r.upstream_id),
    [keys[0].id],
  );
});

test('concurrent reservations enforce the exact budget; a transport error retains its uncertainty hold', async () => {
  const estimate = estimateGatewayReservation(app.kernel.ctx.db, owner, { ...body, store: false });
  assert.ok(estimate.constrainedMicros);
  const { generate, deviceId } = await fixture({
    monthlyBudgetUsd: estimate.constrainedMicros / 1e6,
    budgetMode: 'enforce',
  });
  let notifyStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  respond = async () => {
    notifyStarted();
    await waiting;
    throw new TypeError('unknown network outcome');
  };
  const first = generate();
  await started;
  try {
    assert.equal(attempts(deviceId)[0].status, 'pending');
    assert.equal((await generate()).status, 503);
  } finally {
    release();
  }
  assert.equal((await first).status, 502);
  const rows = attempts(deviceId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost_state, 'unknown');
  assert.equal(rows[0].reserved_micros, estimate.constrainedMicros);
  assert.equal((await generate()).status, 503);
});

test('a new gateway process recovers an interrupted attempt without releasing its outstanding hold', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kh-pool-restart-'));
  const config = {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    secret: 'gateway-restart-test-secret-32-characters',
    secureCookies: false,
    trustProxy: 0,
  };
  let instance = await createApp(config);
  try {
    const db = instance.kernel.ctx.db;
    const now = Date.now();
    db.run(
      "INSERT INTO users(id,username,display_name,password_hash,role) VALUES('old-user','u','u','stub','admin')",
    );
    db.run(
      "INSERT INTO openai_gateway_upstreams(id,user_id,name,encrypted_key,created_at,updated_at) VALUES('old-key','old-user','key','stub',?,?)",
      now,
      now,
    );
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,organization,project,model,
      endpoint,started_at,reserved_micros) VALUES('old-attempt','request',1,'old-user','device','old-key','','',?,'responses',?,712)`,
      model,
      now,
    );
    await instance.kernel.stop();
    instance = await createApp(config);
    const row = instance.kernel.ctx.db.get<{
      status: string;
      cost_state: string;
      reserved_micros: number;
      ended_at: number;
      error_code: string;
      cost_micros: number | null;
    }>("SELECT * FROM openai_gateway_attempts WHERE id='old-attempt'");
    assert.ok(row && row.ended_at >= now);
    assert.deepEqual(
      [row.status, row.cost_state, row.reserved_micros, row.cost_micros, row.error_code],
      ['error', 'unknown', 712, null, 'gateway_interrupted'],
    );
    await instance.kernel.stop();
    instance = await createApp(config);
    const usageRows = instance.kernel.ctx.db
      .all(`SELECT u.status,u.input_tokens,u.output_tokens,u.total_tokens,
      m.cached_input_tokens,m.duration_ms FROM openai_gateway_attempts a JOIN usage u ON u.id=a.usage_id
      JOIN openai_gateway_metrics m ON m.usage_id=u.id WHERE a.id='old-attempt'`);
    assert.deepEqual(
      usageRows.map((row) => ({ ...(row as Record<string, unknown>) })),
      [
        {
          status: 'error',
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          cached_input_tokens: null,
          duration_ms: null,
        },
      ],
    );
    assert.equal(
      instance.kernel.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage')!.n,
      1,
    );
  } finally {
    await instance.kernel.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('an upstream catalog restricts routing to a key that listed the requested model', async () => {
  const { keys, auth, generate, deviceId } = await fixture({ weight: 4 }, {});
  respond = (req) =>
    Response.json({
      object: 'list',
      data: [
        { id: req.headers.get('authorization') === 'Bearer ' + keys[0].apiKey ? 'other' : model },
      ],
    });
  const listing = await request('/openai/v1/models', auth);
  assert.deepEqual(
    (await listing.json()).data.map((m: { id: string }) => m.id).sort(),
    [model, 'other'].sort(),
  );
  respond = completed;
  assert.equal((await generate()).status, 200);
  assert.equal(attempts(deviceId)[0].upstream_id, keys[1].id);
});

test('a completed hosted web search is billed once across repeated stream events', async () => {
  const { generate, deviceId } = await fixture({});
  const item = { type: 'web_search_call', id: 'search-id', status: 'completed' };
  const frames = [
    { type: 'response.output_item.added', item: { ...item, status: 'in_progress' } },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { model, usage, output: [item] } },
  ];
  respond = () =>
    new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  const response = await generate({}, { ...body, stream: true, tools: [{ type: 'web_search' }] });
  await response.text();
  assert.equal(response.status, 200);
  const row = attempts(deviceId)[0];
  assert.equal(row.cost_state, 'estimated');
  assert.equal(row.cost_micros, 10280);
});

test('a cheap new key in a heavily used organization does not divert traffic from an underused organization', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-more' },
    { organization: 'org-more' },
    { organization: 'org-less' },
  );
  const db = app.kernel.ctx.db;
  for (const [key, cost] of [
    [keys[0], 900000],
    [keys[2], 100000],
  ] as const)
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
      organization,project,model,endpoint,started_at,status,cost_micros,cost_state)
      VALUES(?,?,1,?,?,?,'','','model','responses',?,'complete',?,'estimated')`,
      randomUUID(),
      randomUUID(),
      owner,
      'another-device',
      key.id,
      Date.now(),
      cost,
    );
  respond = completed;
  assert.equal((await generate()).status, 200);
  assert.equal(attempts(deviceId)[0].upstream_id, keys[2].id);
});

test('only opt-in stale balance snapshots pause an organization for both catalog and sticky generation', async () => {
  const organization = 'org-snapshot';
  const { keys, auth, generate, deviceId } = await fixture(
    { organization, weight: 4 },
    { organization: 'org-backup' },
  );
  const confirmedAt = Date.now() - 31 * 24 * 3600_000;
  const snapshot = { organization, balanceUsd: 100, confirmedAt };
  assert.equal((await request(admin + '/balances', { cookie }, snapshot, 'PUT')).status, 200);
  respond = completed;
  const headers = { 'thread-id': 'balance-snapshot-session' };
  assert.equal((await generate(headers)).status, 200);
  assert.equal(attempts(deviceId)[0].upstream_id, keys[0].id);
  assert.equal(
    (await request(admin + '/balances', { cookie }, { ...snapshot, pauseWhenStale: true }, 'PUT'))
      .status,
    200,
  );
  const start = calls.length;
  respond = () => Response.json({ object: 'list', data: [{ id: model }] });
  assert.equal((await request('/openai/v1/models', auth)).status, 200);
  respond = completed;
  assert.equal((await generate(headers)).status, 200);
  assert.deepEqual(
    calls.slice(start).map((r) => r.headers.get('OpenAI-Organization')),
    ['org-backup', 'org-backup'],
  );
  assert.deepEqual(
    attempts(deviceId).map((r) => r.upstream_id),
    [keys[0].id, keys[1].id],
  );
});

for (const stream of [false, true]) {
  test(`encrypted history from a ${stream ? 'streamed' : 'JSON'} response follows the issuing key across threads`, async () => {
    const { keys, generate, deviceId } = await fixture(
      { organization: 'org-other', project: 'proj-other' },
      { organization: 'org-issuer', project: 'proj-issuer', weight: 10 },
    );
    const item = { type: 'reasoning', summary: [], encrypted_content: 'cipher-' + randomUUID() };
    respond = () => {
      if (!stream) return Response.json({ status: 'completed', model, usage, output: [item] });
      const frames = [
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { model, usage, status: 'completed' } },
      ];
      return new Response(frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const parent = await generate({ 'thread-id': randomUUID() }, { ...body, stream });
    assert.equal(parent.status, 200);
    assert.ok((await parent.text()).includes(item.encrypted_content));
    assert.equal(attempts(deviceId)[0].upstream_id, keys[1].id);
    const replay = { ...body, input: [item, { role: 'user', content: 'Continue.' }] };
    const start = calls.length;
    respond = completed;
    const next = await generate(stream ? {} : { 'thread-id': randomUUID() }, replay);
    assert.equal(next.status, 200);
    assert.deepEqual(
      calls.slice(start).map((r) => r.headers.get('authorization')),
      ['Bearer ' + keys[1].apiKey],
    );
    assert.deepEqual((await calls[start].json()).input, replay.input);
  });
}

test('an old encrypted history with unknown origin can resume after pinning its original key', async () => {
  const { generate, deviceId, keys, routeGroup } = await fixture(
    { organization: 'org-unrelated-a', project: 'proj-1' },
    { organization: 'org-unrelated-b', project: 'proj-2' },
  );
  const start = calls.length;
  const cipher = 'private-' + randomUUID();
  respond = completed;
  const headers = { 'thread-id': randomUUID() };
  const payload = {
    ...body,
    input: [{ type: 'reasoning', summary: [], encrypted_content: cipher }],
  };
  const response = await generate(headers, payload);
  assert.equal(response.status, 400);
  const { error } = await response.json();
  assert.equal(error.code, 'encrypted_history_route_unknown');
  assert.ok(!JSON.stringify(error).includes(cipher));
  assert.equal(calls.length, start);
  assert.equal(attempts(deviceId).length, 0);
  const configured = await request(
    admin + '/keys/' + deviceId + '/route',
    { cookie },
    { routeGroup, fixedUpstreamId: keys[1].id },
    'PATCH',
  );
  assert.equal(configured.status, 200);
  const retried = await generate(headers, payload);
  assert.equal(retried.status, 200);
  assert.deepEqual(
    calls.slice(start).map((r) => r.headers.get('authorization')),
    ['Bearer ' + keys[1].apiKey],
  );
});

test('encrypted history from two different upstream projects is rejected locally', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-mixed', project: 'proj-a' },
    { organization: 'org-mixed', project: 'proj-b' },
  );
  const items = keys.map(() => ({
    type: 'reasoning',
    encrypted_content: randomUUID(),
    summary: [],
  }));
  for (const item of items) {
    respond = () => Response.json({ status: 'completed', model, usage, output: [item] });
    assert.equal((await generate({ 'thread-id': randomUUID() })).status, 200);
  }
  assert.deepEqual(
    new Set(attempts(deviceId).map((r) => r.upstream_id)),
    new Set(keys.map((k) => k.id)),
  );
  const start = calls.length;
  respond = completed;
  const mixed = await generate({}, { ...body, input: items });
  assert.equal(mixed.status, 400);
  assert.equal((await mixed.json()).error.code, 'encrypted_history_scope_conflict');
  assert.equal(calls.length, start);
  assert.equal(attempts(deviceId).length, 2);
});

test('a Codex child with inherited encrypted history uses its parent thread project across models', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-parent', project: 'proj-other' },
    { organization: 'org-parent', project: 'proj-original', weight: 10 },
  );
  const parent = randomUUID();
  respond = completed;
  assert.equal((await generate({ 'thread-id': parent })).status, 200);
  assert.equal(attempts(deviceId)[0].upstream_id, keys[1].id);
  // This preexisting encrypted item did not travel through the response observer.
  const child = await generate(
    { 'thread-id': randomUUID(), 'x-codex-parent-thread-id': parent },
    {
      ...body,
      model: 'child-model',
      input: [{ type: 'reasoning', encrypted_content: randomUUID(), summary: [] }],
    },
  );
  assert.equal(child.status, 200);
  assert.deepEqual(
    attempts(deviceId).map((r) => r.upstream_id),
    [keys[1].id, keys[1].id],
  );
});

test('a plaintext Codex child prefers its parent key and falls back when the parent has no credit', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-plain-parent-a', project: 'proj-a' },
    { organization: 'org-plain-parent-b', project: 'proj-b' },
  );
  const parent = randomUUID();
  respond = completed;
  assert.equal((await generate({ 'thread-id': parent })).status, 200);
  const issuer = keys.find((key) => key.id === attempts(deviceId)[0].upstream_id)!;
  const fallback = keys.find((key) => key.id !== issuer.id)!;
  respond = (req) =>
    req.headers.get('authorization') === 'Bearer ' + issuer.apiKey
      ? reject('credit_balance_exhausted')
      : completed();
  const child = await generate({ 'thread-id': randomUUID(), 'x-codex-parent-thread-id': parent });
  assert.equal(child.status, 200);
  const childAttempts = attempts(deviceId).slice(1);
  assert.deepEqual(
    childAttempts.map((a) => [a.upstream_id, a.attempt_no, a.error_code]),
    [
      [issuer.id, 1, 'credit_balance_exhausted'],
      [fallback.id, 2, null],
    ],
  );
  assert.equal(childAttempts[0].request_id, childAttempts[1].request_id);
});

test('another device in the same pool cannot recover the issuer from matching ciphertext and thread IDs', async () => {
  const { generate, routeGroup } = await fixture(
    { organization: 'org-device-scope', project: 'proj-a' },
    { organization: 'org-device-scope', project: 'proj-b' },
  );
  const thread = randomUUID();
  const item = { type: 'reasoning', summary: [], encrypted_content: randomUUID() };
  respond = () => Response.json({ status: 'completed', model, usage, output: [item] });
  assert.equal((await generate({ 'thread-id': thread })).status, 200);
  const issued = await request(admin + '/keys', { cookie }, { name: 'second-device', routeGroup });
  assert.equal(issued.status, 201);
  const auth = { authorization: 'Bearer ' + (await issued.json()).key };
  const start = calls.length;
  const copied = await request(
    '/openai/v1/responses',
    { ...auth, 'thread-id': thread, 'x-codex-parent-thread-id': thread },
    { ...body, input: [item] },
  );
  assert.equal(copied.status, 400);
  assert.equal((await copied.json()).error.code, 'encrypted_history_route_unknown');
  assert.equal(calls.length, start);
});

test('a rejected request on another project preserves the last successful thread binding for old history', async () => {
  const { keys, generate, deviceId, routeGroup } = await fixture(
    { organization: 'org-retain-source', project: 'proj-original' },
    { organization: 'org-retain-source', project: 'proj-alternate' },
  );
  const setPin = (id: string | null) =>
    request(
      admin + '/keys/' + deviceId + '/route',
      { cookie },
      { routeGroup, fixedUpstreamId: id },
      'PATCH',
    );
  const headers = { 'thread-id': randomUUID() };
  respond = completed;
  assert.equal((await setPin(keys[0].id)).status, 200);
  assert.equal((await generate(headers)).status, 200);
  assert.equal((await setPin(keys[1].id)).status, 200);
  respond = () => reject('invalid_request_error', 400);
  assert.equal((await generate(headers)).status, 400);
  assert.equal((await setPin(null)).status, 200);
  respond = completed;
  const oldHistory = [{ type: 'reasoning', summary: [], encrypted_content: randomUUID() }];
  const resumed = await generate(headers, { ...body, input: oldHistory });
  assert.equal(resumed.status, 200);
  assert.deepEqual(
    attempts(deviceId).map((r) => [r.upstream_id, r.status]),
    [
      [keys[0].id, 'complete'],
      [keys[1].id, 'error'],
      [keys[0].id, 'complete'],
    ],
  );
  // A successful turn on the alternate project makes a later unobserved item ambiguous.
  assert.equal((await setPin(keys[1].id)).status, 200);
  assert.equal((await generate(headers)).status, 200);
  assert.equal((await setPin(null)).status, 200);
  const start = calls.length;
  const otherOldItem = { type: 'reasoning', summary: [], encrypted_content: randomUUID() };
  const ambiguous = await generate(headers, { ...body, input: [otherOldItem] });
  assert.equal(ambiguous.status, 400);
  assert.equal((await ambiguous.json()).error.code, 'encrypted_history_route_unknown');
  assert.equal(calls.length, start);
});

test('a quota rejection on the pinned issuer is returned without sending encrypted input to another project', async () => {
  const { keys, generate, deviceId, routeGroup } = await fixture(
    { organization: 'org-pinned-out-of-credit', project: 'proj-original' },
    { organization: 'org-pinned-with-credit', project: 'proj-other' },
  );
  const pinned = await request(
    admin + '/keys/' + deviceId + '/route',
    { cookie },
    { routeGroup, fixedUpstreamId: keys[0].id },
    'PATCH',
  );
  assert.equal(pinned.status, 200);
  const item = { type: 'reasoning', summary: [], encrypted_content: randomUUID() };
  respond = () => Response.json({ status: 'completed', model, usage, output: [item] });
  assert.equal((await generate()).status, 200);
  const start = calls.length;
  respond = () => reject('credit_balance_exhausted');
  const replay = await generate({}, { ...body, input: [item] });
  assert.equal(replay.status, 429);
  assert.equal((await replay.json()).error.code, 'credit_balance_exhausted');
  assert.deepEqual(
    calls.slice(start).map((r) => r.headers.get('authorization')),
    ['Bearer ' + keys[0].apiKey],
  );
});

test('pinning a device does not permit ciphertext from a replaced unscoped key', async () => {
  const {
    keys: [original],
    generate,
    deviceId,
    routeGroup,
  } = await fixture({});
  const item = { type: 'reasoning', summary: [], encrypted_content: randomUUID() };
  respond = () => Response.json({ status: 'completed', model, usage, output: [item] });
  assert.equal((await generate()).status, 200);
  const pinned = await request(
    admin + '/keys/' + deviceId + '/route',
    { cookie },
    { routeGroup, fixedUpstreamId: original.id },
    'PATCH',
  );
  assert.equal(pinned.status, 200);
  const rotated = await request(
    admin + '/upstreams/' + original.id,
    { cookie },
    { apiKey: 'fixture-rotate-' + randomUUID() },
    'PATCH',
  );
  assert.equal(rotated.status, 200);
  const start = calls.length;
  const replay = await generate({}, { ...body, input: [item] });
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error.code, 'encrypted_history_scope_conflict');
  assert.equal(calls.length, start);
});

test('a cancelled Codex stream keeps the issuer for an encrypted item already sent to the client', async () => {
  const { keys, generate, deviceId } = await fixture(
    { organization: 'org-cut-short', project: 'proj-1' },
    { organization: 'org-cut-short', project: 'proj-2', weight: 8 },
  );
  const item = { type: 'reasoning', encrypted_content: randomUUID(), summary: [] };
  respond = (upstream) =>
    new Response(
      new ReadableStream({
        start(controller) {
          const frame = { type: 'response.output_item.added', output_index: 0, item };
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
          upstream.signal.addEventListener(
            'abort',
            () => controller.error(upstream.signal.reason),
            { once: true },
          );
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  const stream = await generate({ 'thread-id': randomUUID() }, { ...body, stream: true });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const first = await reader.read();
  assert.ok(new TextDecoder().decode(first.value).includes(item.encrypted_content));
  const aborted = once(calls.at(-1)!.signal, 'abort', { signal: AbortSignal.timeout(3000) });
  await reader.cancel();
  await aborted;
  respond = completed;
  const followUp = await generate(
    {},
    { ...body, input: [item, { role: 'user', content: 'Continue.' }] },
  );
  assert.equal(followUp.status, 200);
  assert.deepEqual(
    attempts(deviceId).map((r) => [r.status, r.upstream_id]),
    [
      ['cancelled', keys[1].id],
      ['complete', keys[1].id],
    ],
  );
});

test('a null encrypted_content field can start a thread in a multi-project pool', async () => {
  const { generate, deviceId } = await fixture(
    { organization: 'org-null-a' },
    { organization: 'org-null-b' },
  );
  const input = [
    { type: 'reasoning', summary: [], encrypted_content: null },
    { role: 'user', content: 'Hello.' },
  ];
  respond = completed;
  const response = await generate({ 'thread-id': randomUUID() }, { ...body, input });
  assert.equal(response.status, 200);
  assert.equal(attempts(deviceId).length, 1);
  assert.deepEqual((await calls.at(-1)!.json()).input, input);
});

for (const version of ['6.2', '6.3']) {
  test(
    'Astra ' + version + ' settles two keys against one organization with unsplit cache writes',
    async () => {
      const organization = 'org-astra-' + version.replace('.', '');
      const config = { organization, monthlyBudgetUsd: 1 };
      const { generate, keys, deviceId } = await fixture(config, config);
      const astra = 'gpt-' + version + '-astra';
      assert.equal(
        (await request(admin + '/balances', { cookie }, { organization, balanceUsd: 2 }, 'PUT'))
          .status,
        200,
      );
      respond = () =>
        Response.json({
          status: 'completed',
          model: astra,
          usage: { ...usage, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 40 } },
        });
      for (const ttl of ['30m', '12h']) {
        assert.equal(
          (await generate({}, { ...body, model: astra, prompt_cache_options: { ttl } })).status,
          200,
        );
      }
      const rows = attempts(deviceId);
      assert.deepEqual(
        rows.map((r) => [r.cost_state, r.cost_micros, r.reserved_micros]),
        [
          ['estimated', 976, 0],
          ['estimated', 1376, 0],
        ],
      );
      assert.equal(new Set(rows.map((r) => r.upstream_id)).size, 2);
      const { pool } = await (await request(admin + '/dashboard', { cookie })).json();
      const balance = pool.balances.find(
        (v: { organization: string }) => v.organization === organization,
      );
      assert.equal(balance.estimatedRemainingUsd, 1.997648);
      assert.equal(balance.unknownCalls, 0);
      for (const key of keys) {
        const item = pool.keys.find((v: { id: string }) => v.id === key.id);
        assert.equal(
          item.remainingBudgetUsd,
          (1e6 - rows.find((r) => r.upstream_id === key.id)!.cost_micros!) / 1e6,
        );
      }
    },
  );
}

test('organization load survives disabling a used key while its sibling stays eligible', async () => {
  const org = 'org-heavy';
  const { keys, generate, deviceId } = await fixture(
    { organization: org, enabled: false },
    { organization: org, weight: 3 },
    { organization: 'org-fresh' },
  );
  app.kernel.ctx.db.run(
    `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
    organization,project,model,endpoint,started_at,status,cost_micros,cost_state)
    VALUES(?,?,1,?,?,?,?,'','model','responses',?,'complete',900000,'estimated')`,
    randomUUID(),
    randomUUID(),
    owner,
    'old-device',
    keys[0].id,
    org,
    Date.now(),
  );
  respond = completed;
  assert.equal((await generate()).status, 200);
  assert.equal(attempts(deviceId)[0].upstream_id, keys[2].id);
});

test('a reassigned key keeps its own budget and cannot move an existing organization charge', async () => {
  const org = 'org-before-change';
  const { keys, generate, deviceId } = await fixture(
    { organization: org, monthlyBudgetUsd: 1 },
    { organization: org },
    { organization: 'org-third' },
  );
  const db = app.kernel.ctx.db;
  for (const [index, organization, cost] of [
    [0, org, 900000],
    [2, 'org-third', 100000],
  ] as const) {
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
      organization,project,model,endpoint,started_at,status,cost_micros,cost_state)
      VALUES(?,?,1,?,?,?,?,'','model','responses',?,'complete',?,'estimated')`,
      randomUUID(),
      randomUUID(),
      owner,
      'old-device',
      keys[index].id,
      organization,
      Date.now(),
      cost,
    );
  }
  assert.equal(
    (
      await request(
        admin + '/upstreams/' + keys[0].id,
        { cookie },
        { organization: 'org-after-change' },
        'PATCH',
      )
    ).status,
    200,
  );
  respond = completed;
  assert.equal((await generate()).status, 200);
  const row = attempts(deviceId)[0];
  assert.equal(row.upstream_id, keys[0].id);
  const { pool } = await (await request(admin + '/dashboard', { cookie })).json();
  const changed = pool.keys.find((k: { id: string }) => k.id === keys[0].id);
  assert.equal(changed.remainingBudgetUsd, (100000 - row.cost_micros!) / 1e6);
  const spend = (name: string) =>
    pool.organizations.find((o: { organization: string }) => o.organization === name).costUsd;
  assert.equal(spend(org), 0.9);
  assert.equal(spend('org-after-change'), row.cost_micros! / 1e6);
});

test('ordered routes exhaust A and B once, continue on C and respect the device allowlist', async () => {
  const { keys, deviceId, routeGroup, auth, generate } = await fixture({ weight: 100 }, {}, {}, {});
  const order = [keys[2], keys[1], keys[3]].map((k) => k.id);
  const route = { routeGroup, fixedUpstreamId: null, upstreamOrder: order };
  assert.equal(
    (await request(admin + '/keys/' + deviceId + '/route', { cookie }, route, 'PATCH')).status,
    200,
  );
  const before = calls.length;
  respond = () => Response.json({ object: 'list', data: [{ id: model }] });
  assert.equal((await request('/openai/v1/models', auth)).status, 200);
  assert.deepEqual(
    calls.slice(before).map((c) => c.headers.get('authorization')),
    [2, 1, 3].map((i) => 'Bearer ' + keys[i].apiKey),
  );
  respond = (req) =>
    req.headers.get('authorization') === 'Bearer ' + keys[3].apiKey
      ? completed()
      : reject('credit_balance_exhausted');
  const thread = { 'thread-id': randomUUID() };
  assert.equal((await generate(thread)).status, 200);
  assert.equal((await generate(thread)).status, 200);
  assert.equal((await generate()).status, 200);
  const rows = attempts(deviceId);
  assert.deepEqual(
    rows.map((r) => r.upstream_id),
    [...order, order[2], order[2]],
  );
  assert.deepEqual(
    rows.map((r) => r.attempt_no),
    [1, 2, 3, 1, 1],
  );
  const dashboard = await report();
  assert.deepEqual(dashboard.deviceActivity.find((d) => d.id === deviceId)?.upstreamOrder, order);
  assert.equal(dashboard.keys.find((k) => k.id === order[1])?.failovers, 1);
  const check = await request('/openai/v1/drift/status', auth);
  assert.equal((await check.json()).routeMode, 'ordered');
});

test('a device issued with an explicit order skips spent budgets until the next cycle', async () => {
  const { keys, routeGroup } = await fixture(
    { resetDay: 13, budgetMode: 'metered', monthlyBudgetUsd: 0.00028 },
    {},
    { weight: 999 },
  );
  const upstreamOrder = [keys[0].id, keys[1].id];
  const issued = await request(
    admin + '/keys',
    { cookie },
    { name: 'in-order', routeGroup, upstreamOrder },
  );
  assert.equal(issued.status, 201);
  const auth = { authorization: 'Bearer ' + (await issued.json()).key, 'thread-id': randomUUID() };
  const run = () => request('/openai/v1/responses', auth, body);
  const start = calls.length;
  respond = completed;
  assert.equal((await run()).status, 200);
  assert.equal((await run()).status, 200);
  const summary = (await report()).keys.find((k) => k.id === keys[0].id)!;
  assert.equal(summary.remainingBudgetUsd, 0);
  assert.equal(summary.resetDay, 13);
  app.kernel.ctx.db.run(
    'UPDATE openai_gateway_attempts SET started_at=? WHERE upstream_id=?',
    summary.cycleStartedAt - 1,
    keys[0].id,
  );
  assert.equal((await run()).status, 200);
  assert.deepEqual(
    calls.slice(start).map((c) => c.headers.get('authorization')),
    [0, 1, 0].map((i) => 'Bearer ' + keys[i].apiKey),
  );
  const current = (await report()).keys.find((k) => k.id === keys[0].id)!;
  assert.equal(current.monthCalls, 1);
  assert.equal(current.lifetimeCalls, 2);
});

test('a previous-cycle quota rejection recovers once and a fresh refusal blocks even a sticky thread', async () => {
  const { keys, routeGroup, generate, deviceId } = await fixture({ resetDay: 15 }, {});
  const upstreamOrder = keys.map((k) => k.id);
  assert.equal(
    (
      await request(
        admin + '/keys/' + deviceId + '/route',
        { cookie },
        { routeGroup, fixedUpstreamId: null, upstreamOrder },
        'PATCH',
      )
    ).status,
    200,
  );
  const thread = { 'thread-id': randomUUID() };
  respond = completed;
  await generate(thread);
  respond = (req) =>
    req.headers.get('authorization') === 'Bearer ' + keys[0].apiKey
      ? reject('insufficient_quota')
      : completed();
  await generate(thread);
  await generate(thread);
  const first = (await report()).keys.find((k) => k.id === keys[0].id)!;
  assert.equal(first.status, 'exhausted');
  app.kernel.ctx.db.run(
    'UPDATE openai_gateway_upstreams SET exhausted_at=? WHERE id=?',
    first.cycleStartedAt - 1,
    keys[0].id,
  );
  assert.equal((await report()).keys.find((k) => k.id === keys[0].id)?.status, 'ready');
  await generate(thread);
  await generate(thread);
  assert.deepEqual(
    attempts(deviceId).map((a) => a.upstream_id),
    [0, 0, 1, 1, 0, 1, 1].map((i) => keys[i].id),
  );
});

test('a revoked primary order cannot be used to retry through a removed backup', async () => {
  const { keys, routeGroup, deviceId, generate } = await fixture({}, {});
  const configure = (upstreamOrder: string[]) =>
    request(
      admin + '/keys/' + deviceId + '/route',
      { cookie },
      { routeGroup, fixedUpstreamId: null, upstreamOrder },
      'PATCH',
    );
  assert.equal((await configure(keys.map((k) => k.id))).status, 200);
  respond = async () => {
    assert.equal((await configure([keys[0].id])).status, 200);
    return reject('insufficient_quota');
  };
  assert.equal((await generate()).status, 401);
  assert.deepEqual(
    attempts(deviceId).map((a) => a.upstream_id),
    [keys[0].id],
  );
});

test('model discovery marks explicit quota refusals without billing and skips exhausted siblings', async () => {
  const organization = 'org-catalog';
  const { keys, routeGroup, deviceId, auth, generate } = await fixture(
    { organization },
    { organization },
    {},
  );
  const route = { routeGroup, fixedUpstreamId: null, upstreamOrder: keys.map((k) => k.id) };
  assert.equal(
    (await request(admin + '/keys/' + deviceId + '/route', { cookie }, route, 'PATCH')).status,
    200,
  );
  const start = calls.length;
  respond = (req) =>
    req.headers.get('authorization') === 'Bearer ' + keys[0].apiKey
      ? reject('insufficient_quota')
      : Response.json({ data: [{ id: model }] });
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await (await request('/openai/v1/models', auth)).json()).data, [
      { id: model },
    ]);
  assert.deepEqual(attempts(deviceId), []);
  respond = completed;
  assert.equal((await generate()).status, 200);
  assert.deepEqual(
    calls.slice(start).map((c) => c.headers.get('authorization')),
    [0, 2, 2, 2].map((i) => 'Bearer ' + keys[i].apiKey),
  );
});

test('model discovery distinguishes transient rate limits from the final quota refusal', async () => {
  const { auth, deviceId } = await fixture({});
  const start = calls.length;
  respond = () => reject('rate_limit_exceeded');
  assert.equal((await request('/openai/v1/models', auth)).status, 429);
  respond = () => reject('billing_hard_limit_reached', 402);
  const rejected = await request('/openai/v1/models', auth);
  assert.equal(rejected.status, 402);
  assert.equal((await rejected.json()).error.code, 'billing_hard_limit_reached');
  assert.equal((await request('/openai/v1/models', auth)).status, 503);
  assert.equal(calls.length - start, 2);
  assert.deepEqual(attempts(deviceId), []);
});

test('model discovery rechecks the device before a subsequent lookup and final delivery', async () => {
  const { keys, auth, routeGroup, deviceId } = await fixture({}, {});
  const path = admin + '/keys/' + deviceId;
  const configure = (upstreamOrder: string[]) =>
    request(
      path + '/route',
      { cookie },
      { routeGroup, fixedUpstreamId: null, upstreamOrder },
      'PATCH',
    );
  assert.equal((await configure(keys.map((k) => k.id))).status, 200);
  const start = calls.length;
  respond = async () => {
    assert.equal((await configure([keys[0].id])).status, 200);
    return Response.json({ data: [{ id: model }] });
  };
  assert.equal((await request('/openai/v1/models', auth)).status, 401);
  assert.equal(calls.length - start, 1);
  respond = async () => {
    assert.equal((await request(path, { cookie }, {}, 'DELETE')).status, 200);
    return Response.json({ data: [{ id: model }] });
  };
  assert.equal((await request('/openai/v1/models', auth)).status, 401);
  assert.equal(calls.length - start, 2);
});

test('model discovery filters an in-flight listing against the latest model permissions', async () => {
  const { keys, auth } = await fixture({});
  respond = async () => {
    const path = admin + '/upstreams/' + keys[0].id;
    assert.equal((await request(path, { cookie }, { models: [model] }, 'PATCH')).status, 200);
    return Response.json({ data: [{ id: model }, { id: 'removed' }] });
  };
  assert.deepEqual((await (await request('/openai/v1/models', auth)).json()).data, [{ id: model }]);
});

test('official-only devices stay isolated until explicitly allowed to discover and use a custom upstream', async () => {
  const baseUrl = 'https://relay.example.test/team/v1';
  const {
    keys: [official, custom],
    auth,
    deviceId,
    routeGroup,
    generate,
  } = await fixture(
    { organization: 'org-custom-transport', project: 'project-a' },
    { baseUrl: baseUrl + '///', models: [model] },
  );
  const route = (changes: object) =>
    request(
      admin + '/keys/' + deviceId + '/route',
      { cookie },
      { routeGroup, fixedUpstreamId: null, ...changes },
      'PATCH',
    );
  const pool = await (await request(admin + '/pool', { cookie })).json();
  const target = pool.upstreams.find((row: { id: string }) => row.id === custom.id);
  assert.equal(target.baseUrl, baseUrl);
  assert.equal(target.source, 'custom');
  assert.equal(target.isDefault, false);
  assert.equal(
    pool.upstreams.find((row: { id: string }) => row.id === official.id).source,
    'official',
  );
  assert.equal(
    pool.devices.find((row: { id: string }) => row.id === deviceId).allowCustomUpstreams,
    false,
  );
  assert.ok(!JSON.stringify(pool).includes(custom.apiKey));
  const start = calls.length;
  respond = () => Response.json({ data: [{ id: model }, { id: 'other' }] });
  const probe = await request(admin + '/upstreams/' + custom.id + '/test', { cookie }, {});
  assert.deepEqual((await probe.json()).models, [model, 'other']);
  assert.equal(calls[start].url, baseUrl + '/models');
  assert.equal(calls[start].headers.get('authorization'), 'Bearer ' + custom.apiKey);
  assert.equal(calls[start].redirect, 'error');
  assert.equal((await request('/openai/v1/models', auth)).status, 200);
  assert.deepEqual(
    calls.slice(start + 1).map((row) => row.url),
    ['https://api.openai.com/v1/models'],
  );
  assert.equal(calls.at(-1)?.headers.get('openai-organization'), 'org-custom-transport');
  assert.equal(calls.at(-1)?.headers.get('openai-project'), 'project-a');
  respond = () => reject('insufficient_quota');
  assert.equal((await generate()).status, 429);
  assert.equal(calls.length, start + 3);
  assert.equal((await generate()).status, 503);
  assert.equal(calls.length, start + 3);
  assert.equal((await route({ allowCustomUpstreams: true })).status, 200);
  respond = () => Response.json({ data: [{ id: model }, { id: 'excluded' }] });
  assert.deepEqual((await (await request('/openai/v1/models', auth)).json()).data, [{ id: model }]);
  respond = completed;
  assert.equal(
    (
      await generate({
        'openai-organization': 'org-injected',
        'openai-project': 'fake',
        cookie: 'session=invalid',
        'x-openai-internal-codex-responses-lite': 'true',
        'x-api-key': 'unused',
        'x-base-url': 'https://other.example.test',
      })
    ).status,
    200,
  );
  const outbound = calls.at(-1)!;
  assert.equal(outbound.url, baseUrl + '/responses');
  assert.equal(outbound.headers.get('authorization'), 'Bearer ' + custom.apiKey);
  for (const header of [
    'openai-organization',
    'openai-project',
    'cookie',
    'x-openai-internal-codex-responses-lite',
    'x-api-key',
    'x-base-url',
  ])
    assert.equal(outbound.headers.get(header), null);
  assert.equal((await outbound.json()).store, false);
  respond = () =>
    Response.json({
      model,
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    });
  const chat = await request('/openai/v1/chat/completions', auth, {
    model,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(chat.status, 200);
  assert.equal(calls.at(-1)?.url, baseUrl + '/chat/completions');
  assert.equal(calls.at(-1)?.headers.get('authorization'), 'Bearer ' + custom.apiKey);
  assert.equal(
    (await route({ allowCustomUpstreams: true, fixedUpstreamId: custom.id })).status,
    400,
  );
  assert.equal((await route({ allowCustomUpstreams: false })).status, 200);
  const after = calls.length;
  assert.equal((await generate()).status, 503);
  assert.equal(calls.length, after);
  const byId = (await report()).keys.find((key) => key.id === custom.id);
  assert.equal(byId?.source, 'custom');
  assert.equal(byId?.calls, 2);
});

test('an explicit main and backup order can cross providers on a quota refusal without sharing credentials', async () => {
  const baseUrl = 'https://backup.example.test/api';
  const {
    keys: [official, custom],
    deviceId,
    routeGroup,
    generate,
  } = await fixture({}, { baseUrl });
  const order = [official.id, custom.id];
  assert.equal(
    (
      await request(
        admin + '/keys/' + deviceId + '/route',
        { cookie },
        { routeGroup, fixedUpstreamId: null, upstreamOrder: order },
        'PATCH',
      )
    ).status,
    200,
  );
  const start = calls.length;
  respond = (req) =>
    req.url === baseUrl + '/responses' ? completed() : reject('insufficient_quota');
  assert.equal((await generate()).status, 200);
  assert.equal((await generate()).status, 200);
  assert.deepEqual(
    calls.slice(start).map((req) => [req.url, req.headers.get('authorization')]),
    [
      ['https://api.openai.com/v1/responses', 'Bearer ' + official.apiKey],
      [baseUrl + '/responses', 'Bearer ' + custom.apiKey],
      [baseUrl + '/responses', 'Bearer ' + custom.apiKey],
    ],
  );
  assert.deepEqual(
    attempts(deviceId).map((a) => a.upstream_id),
    [...order, custom.id],
  );
});

test('an upstream cannot be relabeled or retargeted using an existing secret, catalog or encrypted history', async () => {
  const baseUrl = 'https://alpha.example.test/v1';
  const replacement = 'https://beta.example.test/api/v3';
  const {
    keys: [official, custom],
    deviceId,
    routeGroup,
    auth,
    generate,
  } = await fixture({}, { baseUrl });
  const change = (values: object, id = custom.id) =>
    request(admin + '/upstreams/' + id, { cookie }, values, 'PATCH');
  const start = calls.length;
  for (const values of [
    { organization: 'org-x' },
    { project: 'proj-a' },
    { baseUrl: replacement },
    { baseUrl: replacement, apiKey: custom.apiKey },
    { baseUrl: 'http://localhost:9000', apiKey: 'fixture-key' },
    { source: 'official' },
  ])
    assert.equal((await change(values)).status, 400);
  assert.equal((await change({ baseUrl: replacement, apiKey: official.apiKey })).status, 409);
  assert.equal(
    (await change({ baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture-new' })).status,
    409,
  );
  assert.equal(
    (await change({ baseUrl: replacement, apiKey: 'fixture-new' }, official.id)).status,
    409,
  );
  assert.equal(calls.length, start);
  assert.equal(
    (
      await request(
        admin + '/keys/' + deviceId + '/route',
        { cookie },
        { routeGroup, fixedUpstreamId: custom.id },
        'PATCH',
      )
    ).status,
    200,
  );
  respond = () => Response.json({ data: [{ id: model }] });
  assert.equal((await request('/openai/v1/models', auth)).status, 200);
  assert.equal(calls.at(-1)?.url, baseUrl + '/models');
  const item = { type: 'reasoning', summary: [], encrypted_content: randomUUID() };
  respond = () => Response.json({ status: 'completed', model, usage, output: [item] });
  assert.equal((await generate()).status, 200);
  const newKey = 'fixture-' + randomUUID();
  assert.equal((await change({ baseUrl: replacement, apiKey: newKey })).status, 200);
  const beforeReplay = calls.length;
  const replay = await generate({}, { ...body, input: [item] });
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error.code, 'encrypted_history_scope_conflict');
  assert.equal(calls.length, beforeReplay);
  respond = completed;
  assert.equal((await generate({}, { ...body, model: 'new-catalog-model' })).status, 200);
  assert.equal(calls.at(-1)?.url, replacement + '/responses');
  assert.equal(calls.at(-1)?.headers.get('authorization'), 'Bearer ' + newKey);
});

test('only a missing custom listing endpoint permits discovery via an explicit model list', async () => {
  const {
    keys: [official, custom],
    routeGroup,
    deviceId,
    auth,
    generate,
  } = await fixture(
    { models: [model] },
    { baseUrl: 'https://models.example.test/api', models: [model] },
  );
  const pin = async (fixedUpstreamId: string) => {
    const response = await request(
      admin + '/keys/' + deviceId + '/route',
      { cookie },
      { routeGroup, fixedUpstreamId },
      'PATCH',
    );
    assert.equal(response.status, 200);
  };
  await pin(official.id);
  respond = () => new Response(null, { status: 404 });
  assert.equal((await request('/openai/v1/models', auth)).status, 404);
  await pin(custom.id);
  for (const status of [404, 405, 501]) {
    respond = () => new Response(null, { status });
    const listing = await request('/openai/v1/models', auth);
    assert.equal(listing.status, 200);
    assert.deepEqual((await listing.json()).data, [{ object: 'model', id: model }]);
  }
  const probe = await request(admin + '/upstreams/' + custom.id + '/test', { cookie }, {});
  assert.equal(probe.status, 502);
  assert.match(await probe.text(), /手动填写可用模型/);
  respond = completed;
  assert.equal((await generate()).status, 200);
  const start = calls.length;
  assert.equal((await generate({}, { ...body, model: 'other' })).status, 404);
  assert.equal(calls.length, start);
  respond = () => reject('invalid_api_key', 401);
  assert.equal((await request('/openai/v1/models', auth)).status, 401);
});
