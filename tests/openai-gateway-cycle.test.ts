import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { billingCycle } from '../src/features/openai-gateway/billing-cycle';
import { readKeyAccounts } from '../src/features/openai-gateway/key-accounts';
import { createUpstream } from '../src/features/openai-gateway/pool-admin';
import { KHKernel } from '../src/kernel';
import { SecretVault } from '../src/kernel/crypto';

test('renewal uses Beijing midnight, clamps short months independently and preserves UTC for legacy keys', () => {
  const boundary = Date.parse('2028-02-29T00:00:00+08:00');
  assert.deepEqual(billingCycle(boundary - 1, 31), {
    cycleStartedAt: Date.parse('2028-01-31T00:00:00+08:00'),
    nextResetAt: boundary,
  });
  assert.deepEqual(billingCycle(boundary, 31), {
    cycleStartedAt: boundary,
    nextResetAt: Date.parse('2028-03-31T00:00:00+08:00'),
  });
  const newYear = Date.parse('2027-01-01T00:00:00+08:00');
  assert.equal(billingCycle(newYear, 1).cycleStartedAt, newYear);
  assert.equal(billingCycle(newYear, null).cycleStartedAt, Date.UTC(2026, 11, 1));
  assert.equal(billingCycle(newYear - 1, 1).nextResetAt, newYear);
  assert.equal(
    billingCycle(Date.UTC(2027, 1, 1), 30).nextResetAt,
    Date.parse('2027-02-28T00:00:00+08:00'),
  );
});

test('current per-key ledger, shared balances and quota recovery use the same dispatch boundaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kh-cycle-'));
  const kernel = new KHKernel(dir);
  t.after(async () => {
    await kernel.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const db = kernel.ctx.db;
  const owner = 'admin';
  db.run(
    "INSERT INTO users(id,username,display_name,password_hash,role) VALUES('admin','admin','Owner','fixture','admin')",
  );
  const vault = new SecretVault('test vault for monthly cycle');
  const key = (name: string, resetDay: number | null) =>
    createUpstream(db, vault, owner, {
      name,
      apiKey: 'fixture-' + name,
      organization: 'org',
      routeGroup: name,
      resetDay,
      budgetMode: 'metered',
      monthlyBudgetUsd: 10,
    });
  const first = key('first', 15);
  const second = key('second', 20);
  const legacy = key('legacy', null);
  const start = Date.parse('2027-07-15T00:00:00+08:00');
  const later = Date.parse('2027-07-20T00:00:00+08:00');
  const since = start - 35 * 86400000;
  db.run("INSERT INTO openai_gateway_balances VALUES('admin','org',24000000,?)", since);
  db.run("INSERT INTO openai_gateway_balance_policies VALUES('admin','org',1)");
  for (const [id, at, amount] of [
    ['before', start - 1, 4000000],
    ['on', start, 2000000],
  ] as const) {
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
      organization,project,model,endpoint,started_at,ended_at,status,cost_micros,cost_state)
      VALUES(?,?,1,'admin','device',?,'org','','model','responses',?,?,'complete',?,'estimated')`,
      id,
      id,
      first,
      at,
      at + 1000,
      amount,
    );
  }
  db.run(
    `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
      organization,project,model,endpoint,started_at,reserved_micros)
      VALUES('live','live',1,'admin','device',?,'org','','model','responses',?,500000)`,
    first,
    start,
  );
  const accounts = (now: number) => readKeyAccounts(db, owner, now);
  const current = accounts(start).find((row) => row.id === first)!;
  assert.equal(current.cycleStartedAt, start);
  assert.equal(current.monthCostUsd, 2);
  assert.equal(current.lifetimeCostUsd, 6);
  assert.equal(current.remainingBudgetUsd, 7.5);
  assert.equal(current.organizationRemainingUsd, 17.5);
  assert.equal(current.organizationPaused, true);
  db.run(
    "UPDATE openai_gateway_upstreams SET state='exhausted',state_reason='credit_balance_exhausted',exhausted_at=?",
    start - 1,
  );
  assert.ok(accounts(later).every((row) => row.status === 'exhausted'));
  db.run("UPDATE openai_gateway_upstreams SET state='invalid' WHERE id=?", legacy);
  assert.ok(
    accounts(later - 1)
      .filter((row) => row.id !== legacy)
      .every((row) => row.status === 'exhausted'),
  );
  assert.ok(
    accounts(later)
      .filter((row) => row.id !== legacy)
      .every((row) => row.status === 'ready'),
  );
  assert.equal(accounts(later).find((row) => row.id === legacy)?.status, 'invalid');
  db.run(
    "UPDATE openai_gateway_upstreams SET state_reason='project_spend_limit_exceeded',project='other',exhausted_at=? WHERE id=?",
    later,
    second,
  );
  assert.equal(accounts(later).find((row) => row.id === first)?.status, 'ready');
  assert.equal(accounts(later).find((row) => row.id === second)?.status, 'exhausted');
});

test('a pre-schedule database preserves manual blocks, pinned keys and the original refusal time on restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kh-cycle-upgrade-'));
  let kernel = new KHKernel(dir);
  t.after(async () => {
    await kernel.stop();
    await rm(dir, { recursive: true, force: true });
  });
  kernel.ctx.db.connection.exec(`
    ALTER TABLE openai_gateway_keys DROP COLUMN allow_custom_upstreams;
    ALTER TABLE openai_gateway_upstreams DROP COLUMN base_url;
    ALTER TABLE openai_gateway_keys DROP COLUMN upstream_order;
    ALTER TABLE openai_gateway_upstreams DROP COLUMN metered;
    ALTER TABLE openai_gateway_upstreams DROP COLUMN exhausted_at;
    ALTER TABLE openai_gateway_upstreams DROP COLUMN reset_day;
    INSERT INTO users(id,username,display_name,password_hash,role) VALUES('owner','owner','Owner','stub','admin');
    INSERT INTO openai_gateway_upstreams(id,user_id,name,encrypted_key,state,state_reason,created_at,updated_at,organization,budget_mode)
      VALUES('issuer','owner','fixture','stub','exhausted','credit_balance_exhausted',0,0,'org','enforce');
    INSERT INTO openai_gateway_keys(id,user_id,name,prefix,key_hash,created_at,fixed_upstream_id)
      VALUES('device','owner','fixture','fixture','stub',0,'issuer');
  `);
  await kernel.stop();
  const before = Date.now();
  kernel = new KHKernel(dir);
  const db = kernel.ctx.db;
  const migrated = db.get<{ exhausted_at: number }>(
    "select exhausted_at from openai_gateway_upstreams where id='issuer'",
  )!;
  assert.ok(migrated.exhausted_at >= before && migrated.exhausted_at <= Date.now());
  const account = readKeyAccounts(db, 'owner', Date.now())[0];
  assert.equal(account.status, 'exhausted');
  assert.equal(account.resetDay, null);
  assert.equal(account.source, 'official');
  assert.equal(account.budgetMode, 'enforce');
  const dev = db.get<{
    fixed_upstream_id: string;
    upstream_order: string;
    allow_custom_upstreams: number;
  }>(
    "select fixed_upstream_id,upstream_order,allow_custom_upstreams from openai_gateway_keys where id='device'",
  )!;
  assert.equal(dev.fixed_upstream_id, 'issuer');
  assert.equal(dev.upstream_order, '[]');
  assert.equal(dev.allow_custom_upstreams, 0);
  db.run("UPDATE openai_gateway_upstreams SET exhausted_at=? WHERE id='issuer'", before - 1);
  const newId = createUpstream(db, new SecretVault('fixture'), 'owner', {
    name: 'sibling',
    apiKey: 'fixture',
    organization: 'org',
    resetDay: 1,
  });
  await kernel.stop();
  kernel = new KHKernel(dir);
  assert.equal(
    kernel.ctx.db.get<{ exhausted_at: number }>(
      'select exhausted_at from openai_gateway_upstreams where id=?',
      newId,
    )?.exhausted_at,
    before - 1,
  );
  assert.ok(
    readKeyAccounts(kernel.ctx.db, 'owner', Date.now()).every((row) => row.status === 'exhausted'),
  );
});
