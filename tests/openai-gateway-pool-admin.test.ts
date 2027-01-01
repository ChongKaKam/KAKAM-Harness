import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest } from '../src/kernel/crypto';
import { createApp } from '../src/server/app';
import type { GatewayPool } from '../src/features/openai-gateway/pool-types';

test('pool settings, manual balances and reviewed attempts respect owner, scope and historical identity', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kh-pool-admin-'));
  const localFetch = globalThis.fetch;
  let probeCount = 0;
  globalThis.fetch = async (url, opts) => {
    const target = new Request(url, opts);
    assert.equal(target.url, 'https://api.openai.com/v1/models');
    assert.equal(target.method, 'GET');
    assert.equal(target.redirect, 'error');
    assert.equal(target.headers.get('authorization'), 'Bearer fixture-rotated-credential');
    assert.equal(target.headers.get('openai-organization'), 'org-A');
    assert.equal(target.headers.get('openai-project'), 'proj_alpha');
    probeCount++;
    return Response.json({ data: [{ id: 'fixture-model' }] });
  };
  const app = await createApp({
    dataDir: directory,
    host: '127.0.0.1',
    port: 0,
    secureCookies: false,
    trustProxy: 0,
    secret: 'gateway-pool-admin-test-only-secret',
  });
  const db = app.kernel.ctx.db;
  const owner = randomUUID(),
    second = randomUUID(),
    member = randomUUID(),
    customOwner = randomUUID();
  for (const [id, role] of [
    [owner, 'admin'],
    [second, 'admin'],
    [member, 'user'],
    [customOwner, 'admin'],
  ]) {
    db.run(
      'INSERT INTO users(id,username,display_name,password_hash,role) VALUES(?,?,?,?,?)',
      id,
      id,
      id,
      'unused',
      role,
    );
    db.run('INSERT INTO sessions VALUES(?,?,?)', digest(id), id, Date.now() + 60_000);
  }
  const server = app.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await app.kernel.stop();
    globalThis.fetch = localFetch;
    await rm(directory, { recursive: true, force: true });
  });
  const base =
    'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/admin/openai-gateway';
  const req = (user: string, path: string, method = 'GET', body?: object) =>
    localFetch(base + path, {
      method,
      headers: { cookie: 'kh_session=' + user, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  async function read(user = owner): Promise<GatewayPool> {
    const res = await req(user, '/pool');
    assert.equal(res.status, 200);
    return res.json();
  }
  async function add(user: string, name: string, organization = 'org-A', project = 'proj_alpha') {
    const res = await req(user, '/upstreams', 'POST', {
      name,
      apiKey: 'fixture-secret-' + name,
      routeGroup: 'dev',
      organization,
      project,
    });
    assert.equal(res.status, 201);
    return String((await res.json()).id);
  }
  assert.equal((await req(member, '/pool')).status, 403);
  const customTarget = {
    name: 'vendor',
    apiKey: 'fixture-vendor-only',
    baseUrl: 'https://relay.example.test/v1',
  };
  assert.equal(
    (
      await req(customOwner, '/upstreams', 'POST', {
        ...customTarget,
        baseUrl: customTarget.baseUrl + '/' + customTarget.apiKey,
      })
    ).status,
    400,
  );
  assert.equal(
    (await req(customOwner, '/upstreams', 'POST', { ...customTarget, organization: 'org-A' }))
      .status,
    400,
  );
  const firstCustom = await req(customOwner, '/upstreams', 'POST', customTarget);
  assert.equal(firstCustom.status, 201);
  const customId = (await firstCustom.json()).id;
  assert.equal((await read(customOwner)).upstreams[0].isDefault, false);
  assert.equal((await req(customOwner, '/keys', 'POST', { name: 'unapproved' })).status, 400);
  for (const route of [
    { fixedUpstreamId: customId },
    { upstreamOrder: [customId] },
    { allowCustomUpstreams: true },
  ]) {
    assert.equal(
      (await req(customOwner, '/keys', 'POST', { name: 'approved', ...route })).status,
      201,
    );
  }
  assert.equal(
    (await req(customOwner, '/config', 'PUT', { apiKey: 'fixture-official-only' })).status,
    200,
  );
  const separate = (await read(customOwner)).upstreams;
  assert.equal(separate.length, 2);
  assert.equal(separate[0].source, 'official');
  assert.equal(separate[0].isDefault, true);
  assert.equal(separate[1].id, customId);
  assert.equal(separate[1].baseUrl, customTarget.baseUrl);
  assert.equal(probeCount, 0);
  const a = await add(owner, 'first'),
    b = await add(owner, 'second'),
    other = await add(second, 'foreign');
  const path = '/upstreams/' + a;
  assert.equal((await req(second, path + '/balance', 'PUT', { balanceUsd: 20 })).status, 404);
  assert.equal((await req(member, path + '/balance', 'PUT', { balanceUsd: 20 })).status, 403);
  assert.equal((await req(owner, path + '/balance', 'PUT', { balanceUsd: 20 })).status, 409);
  assert.equal(
    (await req(owner, '/upstreams', 'POST', { name: 'duplicate', apiKey: 'fixture-secret-first' }))
      .status,
    409,
  );
  assert.equal((await req(second, path, 'PATCH', { apiKey: 'some-other-key' })).status, 404);
  assert.equal((await req(second, path + '/test', 'POST')).status, 404);
  assert.equal((await req(owner, path, 'PATCH', { organization: 'bad\r\norg' })).status, 400);
  const device = await req(owner, '/keys', 'POST', { name: 'laptop' });
  assert.equal(device.status, 201);
  const bearer = (await device.json()).key;
  const pool = await read();
  assert.equal(pool.devices[0].routeGroup, 'dev');
  assert.equal(pool.upstreams[0].maskedKey, '••••irst');
  assert.equal(JSON.stringify(pool).includes('fixture-secret-first'), false);
  assert.equal(JSON.stringify(pool).includes(bearer), false);
  assert.equal(pool.upstreams.length, 2);
  const route = '/keys/' + pool.devices[0].id + '/route';
  const sequential = { routeGroup: 'dev', fixedUpstreamId: null, upstreamOrder: [b, a] };
  for (const invalid of [
    { ...sequential, fixedUpstreamId: a },
    { ...sequential, upstreamOrder: [b, b] },
    { ...sequential, upstreamOrder: [b, other] },
    { ...sequential, routeGroup: 'unknown' },
  ]) {
    assert.equal((await req(owner, route, 'PATCH', invalid)).status, 400);
    assert.equal((await req(owner, '/keys', 'POST', { ...invalid, name: 'blocked' })).status, 400);
  }
  assert.equal((await req(owner, route, 'PATCH', sequential)).status, 200);
  assert.equal(
    (await req(owner, route, 'PATCH', { routeGroup: 'dev', fixedUpstreamId: null })).status,
    409,
  );
  assert.deepEqual((await read()).devices[0].upstreamOrder, [b, a]);
  assert.equal((await req(owner, path, 'PATCH', { routeGroup: 'new-group' })).status, 409);
  assert.equal((await read()).upstreams[0].routeGroup, 'dev');
  for (const resetDay of [0, 32, 1.5, '5']) {
    assert.equal((await req(owner, path, 'PATCH', { resetDay })).status, 400);
  }
  assert.equal(
    (await req(owner, path, 'PATCH', { resetDay: 31, monthlyBudgetUsd: 23, budgetMode: 'metered' }))
      .status,
    200,
  );
  assert.equal((await req(owner, path, 'PATCH', { weight: 4 })).status, 200);
  const period = await read();
  assert.equal(period.upstreams[0].resetDay, 31);
  assert.equal(period.upstreams[0].budgetMode, 'metered');
  const account = period.accounts.find((k) => k.id === a)!;
  assert.equal(account.budgetMode, 'metered');
  assert.equal(account.remainingBudgetUsd, 23);
  assert.ok(account.cycleStartedAt <= Date.now() && account.nextResetAt > Date.now());
  assert.equal((await req(owner, path, 'PATCH', { resetDay: null })).status, 200);
  assert.equal((await read()).upstreams[0].resetDay, null);
  assert.equal(
    (await req(owner, route, 'PATCH', { routeGroup: 'dev', fixedUpstreamId: other })).status,
    404,
  );
  assert.equal(
    (await req(owner, route, 'PATCH', { routeGroup: 'unknown', fixedUpstreamId: a })).status,
    400,
  );
  assert.equal(
    (await req(owner, route, 'PATCH', { routeGroup: 'dev', fixedUpstreamId: a })).status,
    200,
  );

  db.run("UPDATE openai_gateway_upstreams SET state='exhausted',state_reason='insufficient_quota'");
  assert.equal(
    (
      await req(owner, path, 'PATCH', {
        weight: 3,
        monthlyBudgetUsd: 12.345678,
        budgetMode: 'enforce',
      })
    ).status,
    200,
  );
  assert.equal((await read()).upstreams[0].state, 'exhausted');
  db.run(
    "UPDATE openai_gateway_upstreams SET state='invalid',state_reason='invalid_api_key' WHERE id=?",
    b,
  );
  assert.equal((await req(owner, '/upstreams/' + b + '/recover', 'POST')).status, 200);
  assert.equal((await read()).upstreams.find((k) => k.id === b)?.state, 'exhausted');
  const addedDuringOutage = await add(owner, 'new-same-org');
  assert.equal(
    (await read()).upstreams.find((k) => k.id === addedDuringOutage)?.state,
    'exhausted',
  );
  assert.equal((await req(owner, path + '/recover', 'POST')).status, 200);
  assert.equal(
    (await read()).upstreams.every((k) => k.state === 'ready'),
    true,
  );
  assert.equal((await read(second)).upstreams[0].state, 'exhausted');
  db.run(
    "INSERT INTO openai_gateway_limits(user_id,scope,model,until_ms) VALUES(?,?,'*',?)",
    owner,
    JSON.stringify(['org-A']),
    Date.now() + 60_000,
  );
  assert.ok((await read()).upstreams.every((k) => k.state === 'cooldown'));
  assert.equal((await req(owner, path + '/recover', 'POST')).status, 200);
  assert.ok((await read()).upstreams.every((k) => k.state === 'ready'));
  assert.equal(
    (
      await req(owner, path, 'PATCH', {
        apiKey: 'fixture-rotated-credential',
        routeGroup: 'new-group',
      })
    ).status,
    200,
  );
  const updated = await read();
  assert.equal(updated.upstreams.find((k) => k.id === a)?.monthlyBudgetUsd, 12.345678);
  assert.equal(updated.devices[0].fixedUpstreamId, a);
  assert.deepEqual(updated.devices[0].upstreamOrder, []);
  assert.equal(updated.devices[0].routeGroup, 'new-group');
  const models = await req(owner, path + '/test', 'POST');
  assert.equal(models.status, 200);
  assert.deepEqual(await models.json(), { models: ['fixture-model'] });
  assert.equal(probeCount, 1);
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage')!.n, 0);

  const when = Date.now() - 60_000;
  for (const [at, amount] of [
    [when, 25],
    [when - 10_000, 11],
    [when - 10_000, 12],
  ]) {
    assert.equal(
      (
        await req(owner, '/balances', 'PUT', {
          organization: 'org-A',
          balanceUsd: amount,
          confirmedAt: at,
        })
      ).status,
      200,
    );
  }
  const amounts = await read();
  assert.deepEqual(amounts.balances, [
    { organization: 'org-A', balanceUsd: 25, confirmedAt: when, pauseWhenStale: false },
  ]);
  assert.deepEqual(
    amounts.balanceHistory.map((h) => h.balanceUsd),
    [25, 12],
  );
  assert.deepEqual((await read(second)).balanceHistory, []);
  const snapshot = { organization: 'org-A', balanceUsd: 25, confirmedAt: when };
  for (const [patch, expected] of [
    [{ pauseWhenStale: true }, true],
    [{}, true],
    [{ pauseWhenStale: false }, false],
  ] as const) {
    assert.equal((await req(owner, '/balances', 'PUT', { ...snapshot, ...patch })).status, 200);
    assert.equal((await read()).balances[0].pauseWhenStale, expected);
  }
  assert.equal(
    (
      await req(owner, '/balances', 'PUT', {
        organization: 'org-A',
        balanceUsd: 10,
        confirmedAt: when + 3_600_000,
      })
    ).status,
    400,
  );

  const attempt = randomUUID(),
    pending = randomUUID();
  for (const [id, state] of [
    [attempt, 'partial'],
    [pending, 'pending'],
  ]) {
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,organization,project,
      model,endpoint,started_at,ended_at,status,cost_state,cost_micros,reserved_micros,price_version)
      VALUES(?,?,1,?,?,?,'org-A','proj_alpha','fixture-model','responses',?,?,?,?,100000,250000,'original-price')`,
      id,
      randomUUID(),
      owner,
      pool.devices[0].id,
      b,
      when,
      state === 'pending' ? null : when + 1,
      state === 'pending' ? 'pending' : 'error',
      state,
    );
  }
  assert.equal((await (await req(second, '/reviews')).json()).total, 0);
  const reviews = await (await req(owner, '/reviews')).json();
  assert.equal(reviews.total, 1);
  assert.equal(reviews.attempts[0].id, attempt);
  assert.equal(reviews.attempts[0].reservedUsd, 0.25);
  const review = (user: string, id: string, amountUsd: number) =>
    req(user, '/reviews/' + id, 'POST', { amountUsd });
  assert.equal((await review(second, attempt, 0)).status, 404);
  assert.equal((await review(owner, pending, 0)).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await review(owner, attempt, 0)).status, 200);
  assert.equal((await review(owner, attempt, 12)).status, 409);
  assert.equal((await (await req(owner, '/reviews')).json()).total, 0);
  assert.deepEqual(
    {
      ...db.get<Record<string, string | number | null>>(
        'SELECT cost_state,original_cost_state,original_cost_micros,original_reserved_micros,cost_micros,reserved_micros,price_version FROM openai_gateway_attempts WHERE id=?',
        attempt,
      ),
    },
    {
      cost_state: 'manual',
      original_cost_state: 'partial',
      original_cost_micros: 100000,
      original_reserved_micros: 250000,
      cost_micros: 0,
      reserved_micros: 0,
      price_version: 'original-price',
    },
  );
});
