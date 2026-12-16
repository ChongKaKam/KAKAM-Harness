import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server/app';
import type { GatewayDashboard } from '../src/features/openai-gateway/dashboard-types';

const dashboard = '/api/admin/openai-gateway/dashboard';
let app: Awaited<ReturnType<typeof createApp>>;
let server: ReturnType<typeof app.app.listen>;
let directory: string, origin: string;
let owner: Awaited<ReturnType<typeof register>>;
let secondAdmin: Awaited<ReturnType<typeof register>>;
let member: Awaited<ReturnType<typeof register>>;

async function register(name: string) {
  const response = await fetch(origin + '/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: name + '@example.test', displayName: name, password: 'fixture' }),
  });
  assert.equal(response.status, 201);
  return {
    id: (await response.json()).user.id as string,
    cookie: response.headers.get('set-cookie')!.split(';')[0],
  };
}

function get(cookie: string, query = '') {
  return fetch(origin + dashboard + query, { headers: { cookie } });
}

async function read(cookie: string, query = '') {
  const response = await get(cookie, query);
  assert.equal(response.status, 200);
  return (await response.json()) as GatewayDashboard;
}

function utcMidnight(daysAgo: number) {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString();
}

function usage(
  user: string,
  daysAgo: number,
  status: string,
  tokens: [number | null, number | null, number | null],
  metrics?: { cached: number | null; duration: number },
  model = '[OpenAI Gateway] test-model',
) {
  const id = randomUUID();
  app.kernel.ctx.db.run(
    'INSERT INTO usage(id,user_id,model_name,input_tokens,output_tokens,total_tokens,status,created_at) VALUES(?,?,?,?,?,?,?,?)',
    id,
    user,
    model,
    ...tokens,
    status,
    utcMidnight(daysAgo),
  );
  if (metrics)
    app.kernel.ctx.db.run(
      'INSERT INTO openai_gateway_metrics(usage_id,cached_input_tokens,duration_ms) VALUES(?,?,?)',
      id,
      metrics.cached,
      metrics.duration,
    );
}

async function start() {
  app = await createApp({
    dataDir: directory,
    secret: 'dashboard-fixture-secret-at-least-32-characters',
    host: '127.0.0.1',
    port: 0,
    secureCookies: false,
    trustProxy: 0,
  });
  server = app.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
}

async function stop() {
  if (server)
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  if (app) await app.kernel.stop();
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'drift-gateway-dashboard-'));
  await start();
  owner = await register('owner');
  secondAdmin = await register('second');
  member = await register('member');
  app.kernel.ctx.db.run("UPDATE users SET role='admin' WHERE id=?", secondAdmin.id);
  // Reproduce the pre-dashboard schema, then upgrade with its original usage rows.
  app.kernel.ctx.db.run('DROP TABLE openai_gateway_metrics');
  usage(owner.id, 2, 'error', [8, 2, 10]);
  usage(owner.id, 6, 'complete', [50, null, null]); // Last included UTC day.
  usage(owner.id, 7, 'complete', [5000, 0, 5000]); // First excluded UTC day.
  usage(owner.id, 1, 'complete', [32, 0, 32], undefined, 'ordinary-chat');
  await stop();
  await start();

  usage(owner.id, 1, 'complete', [900, 100, 1000], { cached: 720, duration: 1500 });
  usage(owner.id, 2, 'complete', [100, 10, 110], { cached: 0, duration: 2500 });
  usage(owner.id, 2, 'cancelled', [null, null, null], { cached: null, duration: 6500 });
  // A post-upgrade non-gateway model with this prefix must stay outside the dashboard across restarts.
  usage(owner.id, 1, 'complete', [300, 30, 330], undefined, '[OpenAI Gateway] chat model label');
  await stop();
  await start();
});

after(async () => {
  await stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('dashboard weights cache hits by input tokens and counts cancelled and legacy calls', async () => {
  const { totals, daily, days } = await read(owner.cookie);
  assert.equal(days, 7);
  assert.deepEqual(totals, {
    calls: 5,
    succeeded: 3,
    failed: 1,
    cancelled: 1,
    successRate: 60,
    inputTokens: 1058,
    outputTokens: 112,
    totalTokens: 1120,
    tokenSamples: 3,
    cachedInputTokens: 720,
    cacheSampleInputTokens: 1000,
    cacheSamples: 2,
    cacheHitRate: 72,
    averageDurationMs: 2000,
    durationSamples: 2,
  });
  assert.deepEqual(
    daily.map((row) => row.day),
    Array.from({ length: 7 }, (_, i) => utcMidnight(6 - i).slice(0, 10)),
  );
  assert.equal(
    daily.reduce((sum, day) => sum + day.calls, 0),
    totals.calls,
  );
  assert.equal(daily[0].cacheHitRate, null);
  assert.equal(daily[0].averageDurationMs, null);
  assert.equal(daily[4].cacheHitRate, 0);
  assert.equal(daily[5].cacheHitRate, 80);
  const month = await read(owner.cookie, '?days=30');
  assert.equal(month.totals.calls, 6);
  assert.equal(month.totals.totalTokens, 6120);
  assert.equal(month.totals.cacheHitRate, 72);
});

test('dashboard only exposes calls for the current administrator and validates the period', async () => {
  assert.equal((await get('')).status, 401);
  assert.equal((await get(member.cookie)).status, 403);
  assert.equal((await get(owner.cookie, '?days=10')).status, 400);
  assert.equal((await get(secondAdmin.cookie, '?userId=' + owner.id)).status, 400);
  const { totals } = await read(secondAdmin.cookie);
  assert.equal(totals.calls, 0);
  assert.equal(totals.totalTokens, null);
  assert.equal(totals.successRate, null);
  assert.equal(totals.cacheHitRate, null);
  assert.equal(totals.averageDurationMs, null);
});

test('pool report separates failover attempts, cache samples, UTC periods and current money', async () => {
  const db = app.kernel.ctx.db;
  const now = Date.now() - 1000;
  const day = new Date(now).toISOString().slice(0, 10);
  const empty = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    request = randomUUID();
  for (const [id, name] of [
    [first, 'first'],
    [second, 'second'],
    [empty, 'unused'],
  ]) {
    db.run(
      `INSERT INTO openai_gateway_upstreams(id,user_id,name,encrypted_key,organization,budget_micros,created_at,updated_at)
      VALUES(?,?,?,'fixture','org',10000000,?,?)`,
      id,
      owner.id,
      name,
      now,
      now,
    );
  }
  db.run(
    'INSERT INTO openai_gateway_balances VALUES(?,?,?,?)',
    owner.id,
    'org',
    15000000,
    now - 1000,
  );
  const emit = (
    id: string,
    no: number,
    req: string,
    status: string,
    code: string | null,
    cost: number | null,
    reserved: number,
    state: string,
    cached: number | null,
  ) => {
    const usageId = randomUUID();
    const reported = cached !== null;
    db.run(
      'INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)',
      usageId,
      owner.id,
      'test',
      reported ? 100 : null,
      reported ? 20 : null,
      reported ? 120 : null,
      status,
      new Date(now).toISOString(),
    );
    db.run('INSERT INTO openai_gateway_metrics VALUES(?,?,?)', usageId, cached, 120);
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,organization,project,model,endpoint,
      started_at,ended_at,status,error_code,cost_micros,reserved_micros,cost_state,usage_id,estimated_input_tokens)
      VALUES(?,?,?,?,'removed-device',?,'org','project','model','responses',?,?,?,?,?,?,?,?,50)`,
      randomUUID(),
      req,
      no,
      owner.id,
      id,
      now,
      now,
      status,
      code,
      cost,
      reserved,
      state,
      usageId,
    );
  };
  emit(first, 1, request, 'error', 'insufficient_quota', 0, 0, 'rejected', null);
  emit(second, 2, request, 'complete', null, 150000, 0, 'estimated', 80);
  emit(second, 1, randomUUID(), 'cancelled', null, null, 100000, 'unknown', null);
  const pool = (await read(owner.cookie, '?from=' + day + '&until=' + day)).pool!;
  assert.equal(pool.logicalRequests, 2);
  assert.equal(pool.logicalSucceeded, 1);
  assert.deepEqual(pool.organizations, [
    { organization: 'org', keys: 2, projects: 1, calls: 3, unreviewedCalls: 1, costUsd: 0.15 },
  ]);
  assert.deepEqual(pool.billing, {
    costUsd: 0.15,
    unreviewedCalls: 1,
    reservedUsd: 0,
    uncertainUsd: 0.1,
    pendingCalls: 0,
  });
  assert.equal(pool.keys.find((k) => k.id === first)!.rejectedCalls, 1);
  assert.equal(pool.keys.find((k) => k.id === second)!.unknownCalls, 1);
  assert.equal(pool.keys.find((k) => k.id === second)!.monthCostUsd, 0.15);
  assert.equal(pool.failovers, 1);
  assert.deepEqual(pool.reasons, [{ id: first, reason: 'insufficient_quota', calls: 1 }]);
  const a = pool.keys.find((k) => k.id === first)!,
    b = pool.keys.find((k) => k.id === second)!;
  assert.equal(a.failed, 1);
  assert.equal(a.failovers, 1);
  assert.equal(b.successRate, 50);
  assert.equal(b.cacheRequestRate, 100);
  assert.equal(b.cacheHitRate, 80);
  assert.equal(b.totalTokens, 120);
  assert.equal(b.estimatedInputTokens, 100);
  assert.equal(b.costUsd, 0.15);
  assert.equal(b.reservedUsd, 0);
  assert.equal(b.uncertainUsd, 0.1);
  assert.equal(b.remainingBudgetUsd, 9.85);
  assert.equal(pool.balances[0].estimatedRemainingUsd, 14.75);
  assert.equal(pool.balances[0].unknownCalls, 1);
  assert.equal(pool.keys.find((k) => k.id === empty)!.cacheHitRate, null);
  assert.ok(pool.devices.every((d) => d.name.includes('已撤销设备')));
  assert.equal((await read(secondAdmin.cookie)).pool!.keys.length, 0);
  assert.equal((await get(owner.cookie, '?from=2021-01-01&until=2024-01-01')).status, 400);
  assert.equal((await get(owner.cookie, '?until=' + day)).status, 400);
  const rolling = await read(owner.cookie, '?days=1');
  assert.equal(rolling.pool!.logicalRequests, 2);
  assert.equal(rolling.granularity, 'hour');
  assert.match(rolling.pool!.daily[0].day, /^\d{4}-\d{2}-\d{2} \d{2}:00$/);
  assert.equal(
    rolling.daily.reduce((n, b) => n + b.calls, 0),
    rolling.totals.calls,
  );
  assert.equal(rolling.pool!.balances[0].stale, false);
  assert.equal(rolling.pool!.balances[0].pauseWhenStale, false);
  db.run(
    'UPDATE openai_gateway_balances SET confirmed_at=? WHERE user_id=?',
    now - 31 * 86400000,
    owner.id,
  );
  db.run('INSERT INTO openai_gateway_balance_policies VALUES(?,?,1)', owner.id, 'org');
  const older = (await read(owner.cookie, '?days=1')).pool!;
  assert.equal(older.balances[0].stale, true);
  assert.equal(older.balances[0].pauseWhenStale, true);
});

test('Astra prices distinguish Fast, long context, explicit write lifetimes and ambiguous usage', async () => {
  const { readGatewayCost } = await import('../src/features/openai-gateway/gateway-pricing');
  const db = app.kernel.ctx.db,
    when = Date.UTC(2026, 11, 14);
  const body = { model: 'gpt-6.3-astra-2026-12-10' };
  const usage = { input: 272000, output: 100, cached: 400, writeTotal: 600 };
  const cost = (overrides = {}, details = {}) =>
    readGatewayCost(db, owner.id, { ...body, ...overrides }, { ...usage, ...details }, when);
  const base = 271000 * 8 + 400 * 0.4 + 600 * 10 + 100 * 40;
  assert.equal(cost().costMicros, base);
  assert.equal(cost().complete, true);
  assert.equal(cost({ service_tier: 'fast' }).costMicros, 2 * base);
  assert.equal(cost({ service_tier: 'fast' }, { tier: 'default' }).costMicros, base);
  assert.equal(
    cost({ service_tier: 'priority' }, { input: 272001 }).costMicros,
    2 * (271001 * 16 + 400 * 0.8 + 600 * 20 + 100 * 60),
  );
  assert.equal(cost({ service_tier: 'flex' }).complete, false);
  assert.equal(cost({}, { writeTotal: null }).complete, false);
  assert.equal(cost({}, { writes30m: 400, writes12h: 500 }).complete, false);
  const mixed = {
    input: [
      {
        role: 'user',
        content: [{ type: 'input_text', text: 'hello', prompt_cache_breakpoint: { ttl: '12h' } }],
      },
    ],
  };
  assert.equal(cost(mixed).complete, false);
  assert.equal(cost(mixed).costMicros, base - 600 * 10);
  assert.equal(
    cost({ ...mixed, prompt_cache_options: { mode: 'explicit' } }).costMicros,
    base + 600 * 10,
  );
  assert.equal(cost({}, { writeTotal: 0, writes30m: 2 }).complete, false);
  assert.equal(cost(mixed, { writes12h: 200 }).costMicros, base + 200 * 10);
  assert.equal(cost(mixed, { writes12h: 200, writes30m: 400, writeTotal: null }).complete, true);
  assert.equal(cost(mixed, { writeTotal: 0 }).complete, true);
  assert.equal(cost({ prompt_cache_options: { ttl: '12h' } }).costMicros, base + 600 * 10);
});

test('a request crossing UTC midnight belongs to the same day in the chart and per-key ledger', async () => {
  const db = app.kernel.ctx.db;
  const id = randomUUID(),
    upstream = randomUUID();
  const midnight = Date.parse(utcMidnight(3));
  const before = new Date(midnight - 1).toISOString().slice(0, 10);
  const after = new Date(midnight).toISOString().slice(0, 10);
  db.run(
    "INSERT INTO openai_gateway_upstreams(id,user_id,name,encrypted_key,created_at,updated_at) VALUES(?,?,'midnight','stub',?,?)",
    upstream,
    secondAdmin.id,
    midnight - 5000,
    midnight - 5000,
  );
  db.run(
    "INSERT INTO usage VALUES(?,?,'cross-midnight',10,5,15,'complete',?)",
    id,
    secondAdmin.id,
    new Date(midnight + 1000).toISOString(),
  );
  db.run('INSERT INTO openai_gateway_metrics VALUES(?,?,?)', id, 3, 2000);
  db.run(
    `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,organization,project,model,endpoint,started_at,ended_at,status,cost_micros,cost_state,usage_id)
    VALUES(?,?,1,?,'time-device',?,'','','cross-midnight','responses',?,?,'complete',5000,'estimated',?)`,
    randomUUID(),
    randomUUID(),
    secondAdmin.id,
    upstream,
    midnight - 1000,
    midnight + 1000,
    id,
  );
  const window = async (day: string) => read(secondAdmin.cookie, '?from=' + day + '&until=' + day);
  const start = await window(before);
  assert.deepEqual(
    [start.totals.calls, start.totals.totalTokens, start.daily[0].day, start.pool!.billing.costUsd],
    [1, 15, before, 0.005],
  );
  assert.equal((await window(after)).totals.calls, 0);
});

test('explicit no-cache Responses and applicable service tiers settle from provider usage', async () => {
  const { readGatewayCost } = await import('../src/features/openai-gateway/gateway-pricing');
  const db = app.kernel.ctx.db,
    at = Date.UTC(2026, 11, 16);
  const usage = { input: 1000, cached: null, output: 10 };
  const request = {
    model: 'gpt-6.3-astra',
    input: 'hello',
    prompt_cache_options: { mode: 'explicit' },
  };
  const plain = readGatewayCost(db, owner.id, request, usage, at);
  assert.deepEqual([plain.costMicros, plain.complete], [8400, true]);
  const implicit = { ...request, prompt_cache_options: { mode: 'implicit' } };
  assert.equal(readGatewayCost(db, owner.id, implicit, usage, at).complete, false);
  const explicit = {
    ...request,
    input: [
      {
        role: 'developer',
        content: [
          { type: 'input_text', text: 'hello', prompt_cache_breakpoint: { mode: 'explicit' } },
        ],
      },
    ],
  };
  assert.equal(readGatewayCost(db, owner.id, explicit, usage, at).complete, false);
  const tierCost = (model: string, tier: string, when = at, input = 1000) =>
    readGatewayCost(
      db,
      owner.id,
      { model },
      { input, cached: 200, output: 10, writeTotal: 100, tier },
      when,
    );
  const standard = 700 * 2 + 200 * 0.1 + 100 * 2.5 + 10 * 10;
  const endPromo = Date.parse('2027-03-01T08:00Z');
  assert.equal(tierCost('gpt-6.2-sol', 'ultrafast', endPromo - 1).costMicros, standard * 3);
  assert.equal(tierCost('gpt-6.2-sol', 'ultrafast', endPromo).costMicros, standard * 6);
  assert.equal(
    tierCost('gpt-6.2-sol', 'ultrafast', at, 300000).costMicros,
    (299700 * 4 + 200 * 0.2 + 100 * 5 + 10 * 15) * 3,
  );
  assert.equal(tierCost('gpt-6.2-astra', 'ultrafast').costMicros, standard * 4 * 3);
  assert.equal(tierCost('gpt-6.3-astra', 'ultrafast').costMicros, null);
  assert.equal(tierCost('gpt-6.1-terra', 'fast').costMicros, standard);
  assert.equal(tierCost('gpt-6.1-sol', 'flex').costMicros, standard / 2);
  assert.equal(tierCost('gpt-6.2-sol', 'flex').costMicros, null);
});

test('price settings are scoped per administrator and the rate at dispatch survives a later edit', async () => {
  const { readGatewayCost, estimateGatewayReservation } =
    await import('../src/features/openai-gateway/gateway-pricing');
  const path = origin + '/api/admin/openai-gateway/prices';
  const model = 'custom-text';
  const setPrice = (cookie: string, rate: number) =>
    fetch(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        model,
        tier: 'default',
        thresholdTokens: 0,
        input: rate,
        cached: 0.2,
        output: 4,
      }),
    });
  assert.equal((await setPrice(member.cookie, 9)).status, 403);
  assert.equal((await setPrice(owner.cookie, 2)).status, 200);
  const db = app.kernel.ctx.db,
    body = { model, input: 'hello', max_output_tokens: 100 };
  const startedAt = Date.now();
  const usage = { input: 100, output: 20, cached: 10 };
  const original = readGatewayCost(db, owner.id, body, usage, startedAt);
  assert.equal(original.complete, true);
  assert.equal(original.costMicros, 262);
  assert.ok(estimateGatewayReservation(db, owner.id, body).constrainedMicros! >= 262);
  assert.equal(
    estimateGatewayReservation(db, owner.id, { ...body, tools: [{ type: 'image_generation' }] })
      .constrainedMicros,
    null,
  );
  assert.equal(readGatewayCost(db, secondAdmin.id, body, usage, startedAt).costMicros, null);
  assert.equal((await setPrice(owner.cookie, 5)).status, 200);
  assert.deepEqual(readGatewayCost(db, owner.id, body, usage, startedAt), original);
  assert.equal(readGatewayCost(db, owner.id, body, usage, Date.now() + 10).costMicros, 532);
  assert.equal(
    readGatewayCost(db, owner.id, body, { input: null, output: null, cached: null }, startedAt)
      .costMicros,
    null,
  );
  assert.equal(
    readGatewayCost(db, owner.id, body, { input: 0, output: 0, cached: 0 }, startedAt).costMicros,
    0,
  );
  assert.equal(
    readGatewayCost(db, owner.id, body, { ...usage, cached: null }, startedAt).complete,
    false,
  );

  const modern = { model: 'gpt-6.2-sol' },
    when = Date.UTC(2026, 11, 1);
  const modernUsage = {
    input: 12000,
    cached: 4000,
    output: 1000,
    writeTotal: 7000,
    writes30m: 3000,
    writes12h: 4000,
  };
  assert.equal(readGatewayCost(db, owner.id, modern, modernUsage, when).costMicros, 39900);
  assert.equal(
    readGatewayCost(db, owner.id, modern, { ...modernUsage, input: 300000 }, when).costMicros,
    1226800,
  );
  assert.equal(
    readGatewayCost(db, owner.id, modern, { ...modernUsage, extraCharges: true }, when).complete,
    false,
  );
  assert.equal(
    readGatewayCost(
      db,
      owner.id,
      { ...modern, tools: [{ type: 'web_search' }] },
      { ...modernUsage, webSearchCalls: 1 },
      when,
    ).costMicros,
    49900,
  );
});
