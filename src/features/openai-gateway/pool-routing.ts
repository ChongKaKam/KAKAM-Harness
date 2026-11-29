import { createHmac, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { Database } from '../../kernel/database';
import type { GatewayDevice } from './keys';
import { HttpError } from '../../kernel/http';
import { estimateGatewayReservation, readGatewayCost } from './gateway-pricing';
import type { RelayResult, UpstreamFailure } from './proxy-response';
import { balanceStaleMs } from './pool-types';

export type GatewayBody = Record<string, unknown> & { model: string };
interface Boundary {
  id: string;
  organization: string;
  project: string;
  region: string;
}
export interface PoolKey extends Boundary {
  encrypted_key: string;
  models_json: string;
  state: string;
  cooldown_until: number | null;
  enabled: number;
  weight: number;
  budget_micros: number | null;
  budget_mode: string;
  used: number;
  active: number;
  requests: number;
  balance: number | null;
}
export interface PoolAttempt {
  key: PoolKey;
  id: string;
  startedAt: number;
  reservedMicros: number;
}
export class PoolUnavailable extends HttpError {
  constructor(
    message: string,
    readonly retryAt?: number,
  ) {
    super(retryAt ? 429 : 503, message);
  }
}
const affinityMs = 24 * 3600_000;

export function sessionDigest(req: Request, device: GatewayDevice, body: GatewayBody) {
  const session = [
    req.get('thread-id'),
    req.get('x-drift-session'),
    req.get('session-id'),
    body.prompt_cache_key,
  ].find((s): s is string => typeof s === 'string' && !!s.trim() && s.length <= 512);
  if (!session) return null;
  return createHmac('sha256', req.get('authorization')!.slice(7))
    .update(
      JSON.stringify(['gateway-session', device.userId, device.deviceId, body.model, session]),
    )
    .digest('hex');
}

function candidates(db: Database, device: GatewayDevice, now: number) {
  const date = new Date(now);
  const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return db.all<PoolKey>(
    `WITH monthly AS (
       SELECT upstream_id, SUM(COALESCE(cost_micros,0)+reserved_micros) AS used,
         SUM(status='pending') AS active,COUNT(*) AS requests
       FROM openai_gateway_attempts WHERE user_id=? AND started_at>=? GROUP BY upstream_id
     ), balances AS (
       SELECT b.organization,CASE WHEN p.pause_when_stale=1 AND b.confirmed_at<?
         THEN 0 ELSE b.balance_micros-COALESCE(SUM(COALESCE(a.cost_micros,0)+a.reserved_micros),0) END AS balance
       FROM openai_gateway_balances b LEFT JOIN openai_gateway_balance_policies p
         ON p.user_id=b.user_id AND p.organization=b.organization
       LEFT JOIN openai_gateway_attempts a
         ON a.user_id=b.user_id AND a.organization=b.organization
         AND (a.started_at>=b.confirmed_at OR a.status='pending' OR a.ended_at>=b.confirmed_at)
       WHERE b.user_id=? GROUP BY b.organization
     ) SELECT u.*, COALESCE(m.used,0) AS used,COALESCE(m.active,0) AS active,
         COALESCE(m.requests,0) AS requests,b.balance FROM openai_gateway_upstreams u
       LEFT JOIN monthly m ON m.upstream_id=u.id LEFT JOIN balances b ON b.organization=u.organization
       WHERE u.user_id=? AND u.route_group=? AND ((? IS NULL AND u.legacy_only=0) OR u.id=?)
       ORDER BY u.created_at,u.id`,
    device.userId,
    monthStart,
    now - balanceStaleMs,
    device.userId,
    device.userId,
    device.routeGroup,
    device.fixedUpstreamId,
    device.fixedUpstreamId,
  );
}

export function allowsModel(key: PoolKey, model: string) {
  const models: string[] = JSON.parse(key.models_json);
  return models.length === 0 || models.includes(model);
}

function sharedScope(key: Boundary) {
  return JSON.stringify(key.organization ? [key.organization] : [null, key.id]);
}

function readyKeys(db: Database, device: GatewayDevice, keys: PoolKey[], now: number) {
  const limits = db.all<{ scope: string; until_ms: number }>(
    'SELECT scope,until_ms FROM openai_gateway_limits WHERE user_id=? AND until_ms>? AND model=?',
    device.userId,
    now,
    '*',
  );
  const until = new Map(limits.map((l) => [l.scope, l.until_ms]));
  let earliest = Infinity;
  const ready = keys.filter((key) => {
    if (!key.enabled || key.state === 'exhausted' || key.state === 'invalid') return false;
    const retryAt = Math.max(key.cooldown_until ?? 0, until.get(sharedScope(key)) ?? 0);
    if (retryAt <= now) return true;
    earliest = Math.min(earliest, retryAt);
    return false;
  });
  if (!ready.length && Number.isFinite(earliest))
    throw new PoolUnavailable('OpenAI temporarily rate-limited available upstream keys.', earliest);
  if (!ready.length)
    throw new PoolUnavailable(
      'No enabled upstream key with available quota in this device route group.',
    );
  return ready;
}

export function catalogKeys(db: Database, device: GatewayDevice) {
  const now = Date.now();
  return readyKeys(db, device, candidates(db, device, now), now).filter(
    (key) =>
      (key.balance === null || key.balance > 0) &&
      (key.budget_mode !== 'enforce' || key.budget_micros === null || key.used < key.budget_micros),
  );
}

function sameProject(a: Boundary, b: Boundary) {
  return (
    a.region === b.region &&
    a.organization === b.organization &&
    a.project === b.project &&
    (a.id === b.id || (!!a.organization && !!a.project))
  );
}

function hasEncryptedHistory(body: GatewayBody) {
  if (!Array.isArray(body.input)) return false;
  return body.input.some(
    (item) =>
      item &&
      typeof item === 'object' &&
      ('encrypted_content' in item ||
        (Array.isArray(item.content) &&
          item.content.some(
            (part: Record<string, unknown> | null) =>
              part && typeof part === 'object' && 'encrypted_content' in part,
          ))),
  );
}

// Balance independent billing organizations first, then credentials within that organization.
// Unconfirmed organizations use separate per-credential scopes.
function chooseNewKey(eligible: PoolKey[], projected: number) {
  if (eligible.length === 1) return eligible[0];
  const budgets = eligible
    .map((k) => k.budget_micros)
    .filter((n): n is number => n !== null && n > 0);
  const typicalBudget = budgets.length
    ? budgets.reduce((sum, n) => sum + n, 0) / budgets.length
    : 1;
  const capacity = (k: PoolKey) => (k.budget_micros || typicalBudget) * k.weight;
  interface Load {
    used: number;
    share: number;
    weight: number;
    active: number;
    requests: number;
  }
  const keyLoad = (k: PoolKey): Load => ({
    used: k.used,
    share: capacity(k),
    weight: k.weight,
    active: k.active,
    requests: k.requests,
  });
  const compare = (a: Load, b: Load) =>
    (a.used + projected) / a.share - (b.used + projected) / b.share ||
    a.active / a.weight - b.active / b.weight ||
    (a.requests + 1) / a.weight - (b.requests + 1) / b.weight;
  const groups = new Map<string, { load: Load; keys: PoolKey[] }>();
  for (const key of eligible) {
    const scope = sharedScope(key);
    let group = groups.get(scope);
    if (!group) {
      group = { load: { used: 0, share: 0, weight: 0, active: 0, requests: 0 }, keys: [] };
      groups.set(scope, group);
    }
    group.keys.push(key);
    group.load.used += key.used;
    group.load.share += capacity(key);
    group.load.weight += key.weight;
    group.load.active += key.active;
    group.load.requests += key.requests;
  }
  const preferred = [...groups.values()].sort((a, b) => compare(a.load, b.load))[0];
  return preferred.keys.sort((a, b) => compare(keyLoad(a), keyLoad(b)))[0];
}

export function reserveAttempt(
  db: Database,
  device: GatewayDevice,
  body: GatewayBody,
  endpoint: string,
  requestId: string,
  sessionHash: string | null,
  previous?: PoolAttempt,
  catalogAllows?: (key: PoolKey, model: string) => boolean,
): PoolAttempt {
  return db.transaction(() => {
    const now = Date.now();
    // A device can be revoked or narrowed between the first attempt and its fallback.
    const authorized = db.get<{ id: string }>(
      `SELECT k.id FROM openai_gateway_keys k JOIN users u ON u.id=k.user_id
      WHERE k.id=? AND k.user_id=? AND k.route_group=? AND k.fixed_upstream_id IS ?
        AND u.role='admin' AND u.active=1`,
      device.deviceId,
      device.userId,
      device.routeGroup,
      device.fixedUpstreamId,
    );
    if (!authorized) throw new HttpError(401, '转发 Key 无效或已撤销');
    const pool = candidates(db, device, now);
    const keys = pool.filter(
      (k) => allowsModel(k, body.model) && (catalogAllows?.(k, body.model) ?? true),
    );
    if (pool.length && !keys.length)
      throw new HttpError(404, 'This model is unavailable in the device route group.');
    const binding = sessionHash
      ? db.get<Boundary & { expires_at: number }>(
          `SELECT upstream_id AS id,organization,project,region,expires_at FROM openai_gateway_bindings
       WHERE user_id=? AND device_id=? AND model=? AND session_hash=?`,
          device.userId,
          device.deviceId,
          body.model,
          sessionHash,
        )
      : undefined;
    const anchor = previous?.key ?? binding;
    const encrypted = hasEncryptedHistory(body);
    if (encrypted && !anchor && keys.some((k) => !sameProject(k, keys[0])))
      throw new PoolUnavailable(
        'Encrypted history needs a fixed upstream key or an existing session in a compatible OpenAI project.',
      );
    const compatible = keys.filter(
      (k) =>
        k.id !== previous?.key.id &&
        (!anchor || (k.region === anchor.region && (!encrypted || sameProject(anchor, k)))),
    );
    const ready = readyKeys(db, device, compatible, now);
    const estimate = estimateGatewayReservation(db, device.userId, body);
    const hold = (key: PoolKey) =>
      key.budget_mode === 'enforce' && key.budget_micros !== null
        ? estimate.constrainedMicros
        : estimate.reservedMicros;
    const eligible = ready.filter((key) => {
      const reserve = hold(key);
      if (
        key.budget_mode === 'enforce' &&
        key.budget_micros !== null &&
        (reserve === null ||
          key.used >= key.budget_micros ||
          key.used + reserve > key.budget_micros)
      )
        return false;
      return key.balance === null || (key.balance > 0 && key.balance >= (reserve ?? 0));
    });
    if (!eligible.length)
      throw new PoolUnavailable(
        'No upstream key has sufficient local budget or a bounded estimate for this request.',
      );
    const key =
      (binding && binding.expires_at > now && eligible.find((k) => k.id === binding.id)) ||
      chooseNewKey(eligible, estimate.reservedMicros ?? 0);
    const id = randomUUID();
    const reservedMicros = hold(key) ?? 0;
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
      organization,project,model,endpoint,started_at,reserved_micros,price_version,estimated_input_tokens)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      requestId,
      previous ? 2 : 1,
      device.userId,
      device.deviceId,
      key.id,
      key.organization,
      key.project,
      body.model,
      endpoint,
      now,
      reservedMicros,
      estimate.priceVersion,
      estimate.estimatedInputTokens,
    );
    if (sessionHash)
      db.run(
        `INSERT INTO openai_gateway_bindings(user_id,device_id,model,session_hash,upstream_id,expires_at,
        organization,project,region) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(user_id,device_id,model,session_hash) DO UPDATE SET upstream_id=excluded.upstream_id,
        expires_at=excluded.expires_at,organization=excluded.organization,project=excluded.project,region=excluded.region`,
        device.userId,
        device.deviceId,
        body.model,
        sessionHash,
        key.id,
        now + affinityMs,
        key.organization,
        key.project,
        key.region,
      );
    return { key, id, startedAt: now, reservedMicros };
  });
}

const quotaCodes = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
]);
export function isQuotaRejection(failure: UpstreamFailure) {
  return (
    failure.beforeGeneration &&
    [400, 402, 403, 429].includes(failure.status) &&
    quotaCodes.has(failure.code ?? '')
  );
}

function markFailure(db: Database, device: GatewayDevice, key: PoolKey, failure: UpstreamFailure) {
  // Ignore errors from a credential replaced by the administrator while this call was in flight.
  if (
    !db.get(
      'SELECT id FROM openai_gateway_upstreams WHERE user_id=? AND id=? AND encrypted_key=? AND organization=? AND project=?',
      device.userId,
      key.id,
      key.encrypted_key,
      key.organization,
      key.project,
    )
  )
    return;
  if ([200, 400, 402, 403, 429].includes(failure.status) && quotaCodes.has(failure.code ?? '')) {
    let clause = 'id=?';
    let scope = [key.id];
    if (key.organization && failure.code !== 'project_spend_limit_exceeded') {
      clause = 'organization=?';
      scope = [key.organization];
    } else if (key.organization && key.project) {
      clause = 'organization=? AND project=?';
      scope = [key.organization, key.project];
    }
    db.run(
      `UPDATE openai_gateway_upstreams SET state='exhausted',state_reason=?,cooldown_until=NULL
      WHERE user_id=? AND ${clause} AND state!='invalid'`,
      failure.code,
      device.userId,
      ...scope,
    );
  } else if ([200, 401].includes(failure.status) && failure.code === 'invalid_api_key') {
    db.run(
      "UPDATE openai_gateway_upstreams SET state='invalid',state_reason=? WHERE user_id=? AND id=?",
      failure.code,
      device.userId,
      key.id,
    );
  } else if (
    failure.status === 429 ||
    (failure.status === 200 && failure.code === 'rate_limit_exceeded')
  ) {
    const until = Date.now() + 1000 * (failure.retrySeconds ?? 30);
    db.run(
      `INSERT INTO openai_gateway_limits(user_id,scope,model,until_ms) VALUES(?,?,'*',?)
      ON CONFLICT(user_id,scope,model) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)`,
      device.userId,
      sharedScope(key),
      until,
    );
    db.run(
      `UPDATE openai_gateway_upstreams SET state='cooldown',state_reason='rate_limit_exceeded',
      cooldown_until=MAX(COALESCE(cooldown_until,0),?) WHERE user_id=? AND (id=? OR (organization=? AND organization!=''))
      AND state IN ('ready','cooldown')`,
      until,
      device.userId,
      key.id,
      key.organization,
    );
  }
}

// A process can exit after dispatch and before final usage. Record the failure in both ledgers
// while leaving the original hold and missing measurements for the administrator to review.
export function recoverInterruptedAttempts(db: Database) {
  db.transaction(() => {
    const interrupted = db.all<{ id: string; user_id: string; model: string }>(
      "SELECT id,user_id,model FROM openai_gateway_attempts WHERE status='pending'",
    );
    const now = Date.now();
    for (const row of interrupted) {
      const usageId = randomUUID();
      db.run(
        `INSERT INTO usage(id,user_id,model_name,status,created_at)
        VALUES(?,?,?,'error',?)`,
        usageId,
        row.user_id,
        '[OpenAI Gateway] ' + row.model,
        new Date(now).toISOString(),
      );
      db.run('INSERT INTO openai_gateway_metrics(usage_id) VALUES(?)', usageId);
      db.run(
        `UPDATE openai_gateway_attempts SET status='error',cost_state='unknown',
        ended_at=?,error_code='gateway_interrupted',usage_id=? WHERE id=?`,
        now,
        usageId,
        row.id,
      );
    }
  });
}

export function settleAttempt(
  db: Database,
  device: GatewayDevice,
  body: GatewayBody,
  attempt: PoolAttempt,
  result: RelayResult,
  durationMs: number,
  httpStatus: number | null,
  errorCode: string | null,
  failure?: UpstreamFailure,
) {
  db.transaction(() => {
    const row = db.get(
      "SELECT id FROM openai_gateway_attempts WHERE id=? AND user_id=? AND status='pending'",
      attempt.id,
      device.userId,
    );
    if (!row) return;
    const usageId = randomUUID();
    const input = result.usage?.input ?? null;
    const output = result.usage?.output ?? null;
    const cached =
      result.cachedInputTokens !== null && input !== null && result.cachedInputTokens > input
        ? null
        : result.cachedInputTokens;
    db.run(
      'INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)',
      usageId,
      device.userId,
      '[OpenAI Gateway] ' + body.model,
      input,
      output,
      result.usage?.total ?? null,
      result.status,
      new Date().toISOString(),
    );
    db.run(
      'INSERT INTO openai_gateway_metrics(usage_id,cached_input_tokens,duration_ms) VALUES(?,?,?)',
      usageId,
      cached,
      Math.max(0, durationMs),
    );
    const rejected =
      !result.usage &&
      (errorCode === 'unreadable_credential' ||
        (failure?.beforeGeneration &&
          [400, 401, 402, 403, 404, 413, 422, 429].includes(failure.status)));
    const cost = rejected
      ? { costMicros: 0, complete: true, priceVersion: null }
      : readGatewayCost(
          db,
          device.userId,
          body,
          { ...result.details, input, output, cached },
          attempt.startedAt,
        );
    if (!rejected && result.status !== 'complete' && !result.terminal) cost.complete = false;
    const state = rejected
      ? 'rejected'
      : cost.complete
        ? 'estimated'
        : cost.costMicros === null
          ? 'unknown'
          : 'partial';
    const remaining = cost.complete
      ? 0
      : Math.max(0, attempt.reservedMicros - (cost.costMicros ?? 0));
    db.run(
      `UPDATE openai_gateway_attempts SET ended_at=?,status=?,error_code=?,http_status=?,reserved_micros=?,
      cost_micros=?,price_version=COALESCE(?,price_version),usage_id=?,cost_state=? WHERE id=?`,
      Date.now(),
      result.status,
      errorCode,
      httpStatus,
      remaining,
      cost.costMicros,
      cost.priceVersion,
      usageId,
      state,
      attempt.id,
    );
    if (failure) markFailure(db, device, attempt.key, failure);
    else if (httpStatus === 200 && result.providerError)
      markFailure(db, device, attempt.key, {
        status: httpStatus,
        code: result.providerError,
        beforeGeneration: false,
        requestId: null,
        retrySeconds: null,
      });
  });
}
