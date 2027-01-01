import { createHmac, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { Database } from '../../kernel/database';
import type { GatewayDevice } from './keys';
import { digest } from '../../kernel/crypto';
import { readHistoryOrigins } from './history-origin';
import { GatewayInputError } from './request-validation';
import { HttpError } from '../../kernel/http';
import { estimateGatewayReservation, readGatewayCost } from './gateway-pricing';
import type { RelayResult, UpstreamFailure } from './proxy-response';
import { balanceStaleMs, officialBaseUrl } from './pool-types';
import {
  clearRenewedQuota,
  cycleKeysCte,
  cycleWindows,
  organizationBalancesCte,
} from './billing-cycle';

export type GatewayBody = Record<string, unknown> & { model: string };
interface Boundary {
  id: string;
  organization: string;
  project: string;
  region: string;
}
export interface PoolKey extends Boundary {
  base_url: string;
  encrypted_key: string;
  models_json: string;
  effective_state: string;
  cooldown_until: number | null;
  enabled: number;
  weight: number;
  budget_micros: number | null;
  effective_budget_mode: string;
  used: number;
  organizationUsed: number | null;
  active: number;
  requests: number;
  balance: number | null;
}
export interface PoolAttempt {
  key: PoolKey;
  id: string;
  startedAt: number;
  reservedMicros: number;
  confirmBinding: () => void;
}
export class PoolUnavailable extends HttpError {
  constructor(
    message: string,
    readonly retryAt?: number,
    readonly reason = 'route_unavailable',
  ) {
    super(retryAt ? 429 : 503, message);
  }
}
const affinityMs = 24 * 3600_000;

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= 512 ? value : undefined;
}

export function sessionRoute(req: Request, device: GatewayDevice, body: GatewayBody) {
  const bearer = req.get('authorization')!.slice(7);
  const thread = [
    req.get('thread-id'),
    req.get('x-drift-session'),
    req.get('session-id'),
    body.prompt_cache_key,
  ]
    .map(identifier)
    .find(Boolean);
  const parent = identifier(req.get('x-codex-parent-thread-id'));
  // Preserve the digest scheme used by the first pool release. A resumed thread may now use a different model.
  const hash = (model: string, id: string) =>
    createHmac('sha256', bearer)
      .update(JSON.stringify(['gateway-session', device.userId, device.deviceId, model, id]))
      .digest('hex');
  return { bearer, thread, parent, hash, current: thread ? hash(body.model, thread) : null };
}

type SessionRoute = ReturnType<typeof sessionRoute>;
interface HistoryBoundary extends Boundary {
  credentialHash: string | null;
}
interface Binding extends HistoryBoundary {
  expires_at: number;
  history_mixed: number;
}
const bindingColumns =
  'upstream_id AS id,organization,project,region,credential_hash AS credentialHash,expires_at,history_mixed';

function relatedBindings(db: Database, device: GatewayDevice, route: SessionRoute): Binding[] {
  if (!route.thread && !route.parent) return [];
  const models = db.all<{ model: string }>(
    'SELECT DISTINCT model FROM openai_gateway_bindings WHERE user_id=? AND device_id=?',
    device.userId,
    device.deviceId,
  );
  const ids = [...new Set([route.thread, route.parent].filter((id): id is string => !!id))];
  const hashes = models.flatMap(({ model }) => ids.map((id) => [model, route.hash(model, id)]));
  return db.all<Binding>(
    `SELECT ${bindingColumns} FROM openai_gateway_bindings
    WHERE user_id=? AND device_id=? AND (model,session_hash) IN
    (SELECT value->>0,value->>1 FROM json_each(?)) ORDER BY expires_at DESC`,
    device.userId,
    device.deviceId,
    JSON.stringify(hashes),
  );
}

function candidates(db: Database, device: GatewayDevice, now: number) {
  return db.all<PoolKey>(
    `WITH ${cycleKeysCte}, charges AS (
       SELECT a.upstream_id,COALESCE(NULLIF(a.organization,''),k.organization) AS organization,
         a.cost_micros,CASE WHEN a.status='pending' OR (k.effective_budget_mode='enforce' AND k.budget_micros IS NOT NULL)
           THEN a.reserved_micros ELSE 0 END AS reserved_micros,a.status
       FROM openai_gateway_attempts a JOIN cycle_keys k
         ON k.id=a.upstream_id AND k.user_id=a.user_id AND k.route_group=?
       WHERE a.user_id=? AND a.started_at>=k.cycle_start
     ), monthly AS (
       SELECT upstream_id, SUM(COALESCE(cost_micros,0)+reserved_micros) AS used,
         SUM(status='pending') AS active,COUNT(*) AS requests
       FROM charges GROUP BY upstream_id
     ), organizations AS (
       SELECT organization, SUM(COALESCE(cost_micros,0)+reserved_micros) AS used
       FROM charges WHERE organization!='' GROUP BY organization
     ), ${organizationBalancesCte} SELECT u.*, COALESCE(m.used,0) AS used,COALESCE(m.active,0) AS active,
         COALESCE(m.requests,0) AS requests,b.balance,o.used AS organizationUsed FROM cycle_keys u
       LEFT JOIN organizations o ON o.organization=u.organization
       LEFT JOIN monthly m ON m.upstream_id=u.id LEFT JOIN balances b ON b.organization=u.organization
       LEFT JOIN json_each(?) ranks ON ranks.value=u.id
       WHERE u.user_id=? AND u.route_group=? AND ((? IS NULL AND u.legacy_only=0) OR u.id=?)
         AND (?=0 OR ranks.key IS NOT NULL)
         AND (u.base_url=? OR ?=1)
       ORDER BY ranks.key,u.created_at,u.id`,
    cycleWindows(now),
    device.userId,
    device.routeGroup,
    device.userId,
    now - balanceStaleMs,
    device.userId,
    JSON.stringify(device.upstreamOrder),
    device.userId,
    device.routeGroup,
    device.fixedUpstreamId,
    device.fixedUpstreamId,
    device.upstreamOrder.length,
    officialBaseUrl,
    Number(
      !!device.fixedUpstreamId || device.upstreamOrder.length > 0 || device.allowCustomUpstreams,
    ),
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
    if (!key.enabled || key.effective_state === 'exhausted' || key.effective_state === 'invalid')
      return false;
    const retryAt = Math.max(key.cooldown_until ?? 0, until.get(sharedScope(key)) ?? 0);
    if (retryAt <= now) return true;
    earliest = Math.min(earliest, retryAt);
    return false;
  });
  if (!ready.length && Number.isFinite(earliest))
    throw new PoolUnavailable(
      'Available upstream keys are temporarily rate-limited.',
      earliest,
      'cooldown',
    );
  if (!ready.length) {
    const enabled = keys.filter((k) => k.enabled);
    throw new PoolUnavailable(
      'No enabled upstream key with available quota in this device route group.',
      undefined,
      !keys.length
        ? 'route_unavailable'
        : !enabled.length
          ? 'disabled'
          : enabled.every((k) => k.effective_state === 'exhausted')
            ? 'exhausted'
            : enabled.every((k) => k.effective_state === 'invalid')
              ? 'invalid'
              : 'route_unavailable',
    );
  }
  return ready;
}

// A device may be revoked or narrowed while awaiting any upstream response.
function requireDeviceRoute(db: Database, device: GatewayDevice) {
  const authorized = db.get<{ id: string }>(
    `SELECT k.id FROM openai_gateway_keys k JOIN users u ON u.id=k.user_id
    WHERE k.id=? AND k.user_id=? AND k.route_group=? AND k.fixed_upstream_id IS ? AND k.upstream_order=? AND k.allow_custom_upstreams=?
      AND u.role='admin' AND u.active=1`,
    device.deviceId,
    device.userId,
    device.routeGroup,
    device.fixedUpstreamId,
    JSON.stringify(device.upstreamOrder),
    Number(device.allowCustomUpstreams),
  );
  if (!authorized) throw new HttpError(401, '转发 Key 无效或已撤销');
}

export function catalogKeys(db: Database, device: GatewayDevice) {
  const now = Date.now();
  return readyKeys(db, device, candidates(db, device, now), now).filter(
    (key) =>
      (key.balance === null || key.balance > 0) &&
      (key.effective_budget_mode === 'warn' ||
        key.budget_micros === null ||
        key.used < key.budget_micros),
  );
}

// One snapshot per GET /models. Reuse the ledger totals between network calls
// unless this SQLite connection or another writer changed data, or a balance aged out.
export function catalogSnapshot(db: Database, device: GatewayDevice) {
  let revision: string | undefined;
  let keys = new Map<string, PoolKey>();
  return () => {
    requireDeviceRoute(db, device);
    const { version } = db.get<{ version: string }>(
      `SELECT total_changes() || ':' || data_version || ':' || (
        SELECT COUNT(*) FROM openai_gateway_balances WHERE user_id=? AND confirmed_at<?
      ) AS version FROM pragma_data_version`,
      device.userId,
      Date.now() - balanceStaleMs,
    )!;
    if (version !== revision) {
      try {
        keys = new Map(catalogKeys(db, device).map((key) => [key.id, key]));
      } catch (error) {
        // A rejection can exhaust the last key. Let the caller return its original error.
        if (!revision || !(error instanceof PoolUnavailable)) throw error;
        keys = new Map();
      }
      revision = version;
    }
    return keys;
  };
}

function sameProject(a: Boundary, b: Boundary) {
  return (
    a.region === b.region &&
    a.organization === b.organization &&
    a.project === b.project &&
    (a.id === b.id || (!!a.organization && !!a.project))
  );
}

function matchesOrigin(origin: HistoryBoundary, key: PoolKey) {
  if (origin.region !== key.region) return false;
  if (origin.organization && origin.project)
    return origin.organization === key.organization && origin.project === key.project;
  return (
    origin.id === key.id &&
    !!origin.credentialHash &&
    origin.credentialHash === digest(key.encrypted_key) &&
    (!origin.organization || key.organization === origin.organization) &&
    (!origin.project || key.project === origin.project)
  );
}

function ambiguousHistory(): never {
  throw new GatewayInputError(
    'encrypted_history_route_unknown',
    'input',
    'Drift cannot identify the upstream for this encrypted history. In gateway settings, pin this device to the original upstream key and resume the conversation. For OpenAI keys in the same project, configure the organization and project IDs.',
  );
}
function conflictingHistory(): never {
  throw new GatewayInputError(
    'encrypted_history_scope_conflict',
    'input',
    'This encrypted history has no compatible key for the requested model in the device route. Restore access to the original upstream and region, or start a new conversation.',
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
    // Routing includes disabled siblings. Only legacy attempts lacking a
    // recorded organization follow the key. Never reassign a balance charge.
    group.load.used = key.organization ? (key.organizationUsed ?? 0) : key.used;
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
  route: SessionRoute,
  previous: readonly PoolAttempt[] = [],
  catalogAllows?: (key: PoolKey, model: string) => boolean,
): PoolAttempt {
  return db.transaction(() => {
    const now = Date.now();
    requireDeviceRoute(db, device);
    const pool = candidates(db, device, now);
    const keys = pool.filter(
      (k) => allowsModel(k, body.model) && (catalogAllows?.(k, body.model) ?? true),
    );
    if (pool.length && !keys.length)
      throw new HttpError(404, 'This model is unavailable in the device route group.');
    const sessionHash = route.current;
    const binding = sessionHash
      ? db.get<Binding>(
          `SELECT ${bindingColumns} FROM openai_gateway_bindings
      WHERE user_id=? AND device_id=? AND model=? AND session_hash=?`,
          device.userId,
          device.deviceId,
          body.model,
          sessionHash,
        )
      : undefined;
    const { origins, unknown } = readHistoryOrigins(db, device, route.bearer, body.input);
    const encrypted = unknown > 0 || origins.length > 0;
    const related =
      (!binding && route.parent) || (encrypted && unknown && !binding?.credentialHash)
        ? relatedBindings(db, device, route)
        : [];
    let compatible = keys;
    if (encrypted) {
      // Each directly observed item constrains delivery, even on a manually pinned device.
      let required: HistoryBoundary[] = origins;
      if (unknown && !device.fixedUpstreamId) {
        const lineage = binding?.credentialHash
          ? [binding]
          : related.filter((b) => b.credentialHash);
        if (lineage.some((b) => b.history_mixed)) ambiguousHistory();
        if (lineage.length) required = required.concat(lineage);
        else if (pool.some((k) => !sameProject(k, pool[0]))) ambiguousHistory();
      }
      compatible = keys.filter((key) => required.every((origin) => matchesOrigin(origin, key)));
      if (!compatible.length && required.length) conflictingHistory();
    } else if (binding) compatible = keys.filter((k) => k.region === binding.region);
    const first = previous[0]?.key;
    if (first) {
      const attempted = new Set(previous.map((attempt) => attempt.key.id));
      compatible = compatible.filter(
        (k) =>
          !attempted.has(k.id) &&
          k.region === first.region &&
          (!encrypted || sameProject(first, k)),
      );
    }
    const ready = readyKeys(db, device, compatible, now);
    const estimate = estimateGatewayReservation(db, device.userId, body);
    const hold = (key: PoolKey) =>
      key.effective_budget_mode === 'enforce' && key.budget_micros !== null
        ? estimate.constrainedMicros
        : estimate.reservedMicros;
    const eligible = ready.filter((key) => {
      const reserve = hold(key);
      if (
        key.effective_budget_mode !== 'warn' &&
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
        undefined,
        'budget',
      );
    // An explicit order wins over load and cache affinity, but only after scope and budget checks.
    const key =
      (device.upstreamOrder.length > 0 && eligible[0]) ||
      (binding && binding.expires_at > now && eligible.find((k) => k.id === binding.id)) ||
      (route.parent &&
        related
          .filter((b) => b.credentialHash && b.expires_at > now)
          .map((b) => eligible.find((k) => k.id === b.id))
          .find(Boolean)) ||
      chooseNewKey(eligible, estimate.reservedMicros ?? 0);
    const id = randomUUID();
    const reservedMicros = hold(key) ?? 0;
    db.run(
      `INSERT INTO openai_gateway_attempts(id,request_id,attempt_no,user_id,device_id,upstream_id,
      organization,project,model,endpoint,started_at,reserved_micros,price_version,estimated_input_tokens)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      requestId,
      previous.length + 1,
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
    const credentialHash = digest(key.encrypted_key);
    const bindingIdentity = [device.userId, device.deviceId, body.model, sessionHash] as const;
    if (sessionHash) {
      // Reserve stickiness for concurrent calls. This row cannot attest to a history until delivery.
      db.run(
        `INSERT OR IGNORE INTO openai_gateway_bindings
        (user_id,device_id,model,session_hash,upstream_id,expires_at,organization,project,region)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        ...bindingIdentity,
        key.id,
        now + affinityMs,
        key.organization,
        key.project,
        key.region,
      );
    }
    const confirmBinding = () => {
      if (!sessionHash) return;
      db.transaction(() => {
        const prior = db.get<Binding>(
          `SELECT ${bindingColumns} FROM openai_gateway_bindings
          WHERE user_id=? AND device_id=? AND model=? AND session_hash=?`,
          ...bindingIdentity,
        );
        if (!prior) return;
        if (endpoint !== 'responses') {
          // Chat Completions has no Responses ciphertext to attest to.
          if (!prior.credentialHash)
            db.run(
              `UPDATE openai_gateway_bindings SET upstream_id=?,expires_at=?,organization=?,project=?,region=?
              WHERE user_id=? AND device_id=? AND model=? AND session_hash=?`,
              key.id,
              Date.now() + affinityMs,
              key.organization,
              key.project,
              key.region,
              ...bindingIdentity,
            );
          return;
        }
        const mixed =
          prior.history_mixed || (prior.credentialHash && !matchesOrigin(prior, key)) ? 1 : 0;
        db.run(
          `UPDATE openai_gateway_bindings SET upstream_id=?,expires_at=?,organization=?,project=?,
          region=?,credential_hash=?,history_mixed=?
          WHERE user_id=? AND device_id=? AND model=? AND session_hash=?`,
          key.id,
          Date.now() + affinityMs,
          key.organization,
          key.project,
          key.region,
          credentialHash,
          mixed,
          ...bindingIdentity,
        );
      });
    };
    return { key, id, startedAt: now, reservedMicros, confirmBinding };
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
    [200, 400, 402, 403, 429].includes(failure.status) &&
    quotaCodes.has(failure.code ?? '')
  );
}

export function markFailure(
  db: Database,
  device: GatewayDevice,
  key: PoolKey,
  failure: UpstreamFailure,
) {
  // Ignore errors from a credential replaced by the administrator while this call was in flight.
  if (
    !db.get(
      'SELECT id FROM openai_gateway_upstreams WHERE user_id=? AND id=? AND encrypted_key=? AND base_url=? AND organization=? AND project=?',
      device.userId,
      key.id,
      key.encrypted_key,
      key.base_url,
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
    // A late project refusal cannot narrow a concurrent organization-wide block.
    if (key.organization && failure.code === 'project_spend_limit_exceeded') {
      clearRenewedQuota(db, device.userId);
      clause += " AND (state!='exhausted' OR state_reason='project_spend_limit_exceeded')";
    }
    db.run(
      `UPDATE openai_gateway_upstreams SET state='exhausted',state_reason=?,exhausted_at=?,cooldown_until=NULL
      WHERE user_id=? AND ${clause} AND state!='invalid'`,
      failure.code,
      Date.now(),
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
      `WITH ${cycleKeysCte}
      UPDATE openai_gateway_upstreams SET state='cooldown',state_reason='rate_limit_exceeded',exhausted_at=NULL,
      cooldown_until=MAX(COALESCE(cooldown_until,0),?) WHERE user_id=? AND (id=? OR (organization=? AND organization!=''))
      AND id IN (SELECT id FROM cycle_keys WHERE effective_state IN ('ready','cooldown'))`,
      cycleWindows(Date.now()),
      device.userId,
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
        (httpStatus === 200 &&
          result.initialRejection &&
          quotaCodes.has(result.providerError ?? '')) ||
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
