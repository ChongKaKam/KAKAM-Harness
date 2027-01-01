import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import { Router } from 'express';
import { z } from 'zod';
import type { SecretVault } from '../../kernel/crypto';
import type { Database } from '../../kernel/database';
import { HttpError } from '../../kernel/http';
import { readJSON } from './proxy-response';
import { officialBaseUrl, upstreamSource } from './pool-types';
import { lacksCatalog, upstreamBaseUrl, type UpstreamClient } from './upstream';
import { readKeyAccounts } from './key-accounts';
import { clearRenewedQuota, cycleKeysCte, cycleWindows } from './billing-cycle';
import type {
  GatewayPool,
  PoolBalance,
  PoolDevice,
  PoolUpstream,
  PoolReviewAttempt,
} from './pool-types';

export const apiKeySchema = z
  .string()
  .trim()
  .max(4096)
  .regex(/^[!-~]+$/, '请输入有效的上游 API Key');
const label = z
  .string()
  .trim()
  .max(128)
  .regex(/^[^\p{C}]*$/u);
const dollars = z.number().min(0).max(1_000_000_000);
const officialId = z
  .string()
  .trim()
  .max(128)
  .regex(/^[A-Za-z0-9_-]*$/, '请输入官方组织或项目 ID');
const settings = z.strictObject({
  name: label.min(1).max(80),
  apiKey: apiKeySchema,
  baseUrl: upstreamBaseUrl.optional(),
  organization: officialId.optional(),
  project: officialId.optional(),
  region: label.optional(),
  routeGroup: label.min(1).optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
  weight: z.number().int().min(1).max(1000).optional(),
  monthlyBudgetUsd: dollars.nullable().optional(),
  budgetMode: z.enum(['warn', 'metered', 'enforce']).optional(),
  resetDay: z.number().int().min(1).max(31).nullable().optional(),
  enabled: z.boolean().optional(),
});
export const deviceRoute = z.strictObject({
  routeGroup: label.min(1),
  fixedUpstreamId: z.uuid().nullable(),
  upstreamOrder: z.array(z.uuid()).max(100).default([]),
  allowCustomUpstreams: z.boolean().default(false),
});
type UpstreamSettings = z.infer<typeof settings>;
interface UpstreamRow {
  id: string;
  user_id: string;
  name: string;
  encrypted_key: string;
  base_url: string;
  organization: string;
  project: string;
  region: string;
  route_group: string;
  models_json: string;
  weight: number;
  budget_micros: number | null;
  budget_mode: 'warn' | 'enforce';
  metered: number;
  reset_day: number | null;
  enabled: number;
  state: PoolUpstream['state'];
  state_reason: string | null;
  cooldown_until: number | null;
  is_default: number;
  legacy_only: number;
  created_at: number;
  updated_at: number;
}

export function readCredential(vault: SecretVault, encrypted?: string | null) {
  if (!encrypted) return;
  try {
    const result = apiKeySchema.safeParse(vault.decrypt(encrypted));
    if (result.success) return result.data;
  } catch {
    // Allow administrators to replace unreadable credentials without exposing the vault error.
  }
}

function ownedUpstream(db: Database, owner: string, id: string) {
  const row = db.get<UpstreamRow>(
    'SELECT * FROM openai_gateway_upstreams WHERE user_id=? AND id=?',
    owner,
    id,
  );
  if (!row) throw new HttpError(404, '上游 Key 不存在');
  return row;
}

function present(
  row: UpstreamRow & { effective_state: PoolUpstream['state'] },
  vault: SecretVault,
  scopeUntil: number,
  now: number,
): PoolUpstream {
  const key = readCredential(vault, row.encrypted_key);
  const until = Math.max(row.cooldown_until ?? 0, scopeUntil);
  const canCool = row.effective_state === 'ready' || row.effective_state === 'cooldown';
  const cooling = canCool && until > now;
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    source: upstreamSource(row.base_url),
    organization: row.organization,
    project: row.project,
    region: row.region,
    routeGroup: row.route_group,
    models: JSON.parse(row.models_json) as string[],
    weight: row.weight,
    monthlyBudgetUsd: row.budget_micros === null ? null : row.budget_micros / 1e6,
    budgetMode: row.metered ? 'metered' : row.budget_mode,
    resetDay: row.reset_day,
    enabled: !!row.enabled,
    state: canCool ? (cooling ? 'cooldown' : 'ready') : row.effective_state,
    stateReason: cooling ? 'rate_limit_exceeded' : canCool ? null : row.state_reason,
    cooldownUntil: cooling ? until : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isDefault: !!row.is_default,
    legacyOnly: !!row.legacy_only,
    maskedKey: key && key.length >= 12 ? '••••' + key.slice(-4) : '••••',
  };
}

function preventDuplicate(
  db: Database,
  vault: SecretVault,
  owner: string,
  key: string,
  excludeId: string,
) {
  const others = db.all<{ encrypted_key: string }>(
    'SELECT encrypted_key FROM openai_gateway_upstreams WHERE user_id=? AND id<>? AND legacy_only=0',
    owner,
    excludeId,
  );
  if (others.some((row) => readCredential(vault, row.encrypted_key) === key))
    throw new HttpError(409, '此上游 API Key 已添加');
}

function inheritQuota(
  db: Database,
  owner: string,
  id: string,
  organization: string,
  project: string,
) {
  if (!organization) return;
  const source = db.get<{ state_reason: string; exhausted_at: number | null }>(
    `SELECT state_reason,exhausted_at FROM openai_gateway_upstreams WHERE user_id=? AND id<>? AND organization=?
       AND state='exhausted' AND (state_reason<>'project_spend_limit_exceeded' OR (project<>'' AND project=?))
       ORDER BY (state_reason='project_spend_limit_exceeded'),exhausted_at DESC LIMIT 1`,
    owner,
    id,
    organization,
    project,
  );
  if (source)
    db.run(
      `UPDATE openai_gateway_upstreams SET state='exhausted',state_reason=?,exhausted_at=?,cooldown_until=NULL
    WHERE user_id=? AND id=? AND state<>'invalid'`,
      source.state_reason,
      source.exhausted_at,
      owner,
      id,
    );
}

function validateTarget(baseUrl: string, apiKey?: string, organization?: string, project?: string) {
  if (apiKey && apiKey.length >= 8 && baseUrl.includes(apiKey))
    throw new HttpError(400, '请勿把 API Key 放在 Base URL 中');
  if (baseUrl !== officialBaseUrl && (organization || project))
    throw new HttpError(400, '只有 OpenAI 官方上游可设置组织和项目 ID');
}

// Called inside a transaction so simultaneous updates cannot create two default keys or duplicate credentials.
export function createUpstream(
  db: Database,
  vault: SecretVault,
  owner: string,
  input: UpstreamSettings,
) {
  const id = randomUUID();
  const baseUrl = upstreamBaseUrl.parse(input.baseUrl ?? officialBaseUrl);
  validateTarget(baseUrl, input.apiKey, input.organization, input.project);
  clearRenewedQuota(db, owner);
  preventDuplicate(db, vault, owner, input.apiKey, id);
  const hasDefault = !!db.get(
    'SELECT id FROM openai_gateway_upstreams WHERE user_id=? AND is_default=1',
    owner,
  );
  const now = Date.now();
  db.run(
    `INSERT INTO openai_gateway_upstreams(
    id,user_id,name,encrypted_key,base_url,organization,project,region,route_group,models_json,weight,budget_micros,
    budget_mode,metered,reset_day,enabled,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    owner,
    input.name,
    vault.encrypt(input.apiKey),
    baseUrl,
    input.organization ?? '',
    input.project ?? '',
    input.region ?? '',
    input.routeGroup ?? 'default',
    JSON.stringify([...new Set(input.models ?? [])]),
    input.weight ?? 1,
    input.monthlyBudgetUsd == null ? null : Math.round(input.monthlyBudgetUsd * 1e6),
    input.budgetMode === 'enforce' ? 'enforce' : 'warn',
    Number(input.budgetMode === 'metered'),
    input.resetDay ?? null,
    Number(input.enabled ?? true),
    Number(!hasDefault && baseUrl === officialBaseUrl),
    now,
    now,
  );
  inheritQuota(db, owner, id, input.organization ?? '', input.project ?? '');
  return id;
}

export function rotateUpstream(
  db: Database,
  vault: SecretVault,
  owner: string,
  id: string,
  key: string,
) {
  const row = ownedUpstream(db, owner, id);
  preventDuplicate(db, vault, owner, key, id);
  if (readCredential(vault, row.encrypted_key) === key) return;
  clearRenewedQuota(db, owner);
  db.run('DELETE FROM openai_gateway_key_balances WHERE user_id=? AND upstream_id=?', owner, id);
  db.run(
    `UPDATE openai_gateway_upstreams SET encrypted_key=?,state='ready',state_reason=NULL,exhausted_at=NULL,
    cooldown_until=NULL,updated_at=? WHERE user_id=? AND id=?`,
    vault.encrypt(key),
    Date.now(),
    owner,
    id,
  );
  inheritQuota(db, owner, id, row.organization, row.project);
}

export function validateDeviceRoute(
  db: Database,
  owner: string,
  route: z.infer<typeof deviceRoute>,
  previousId?: string | null,
) {
  const { routeGroup, fixedUpstreamId: fixedId, upstreamOrder, allowCustomUpstreams } = route;
  if (allowCustomUpstreams && (fixedId || upstreamOrder.length))
    throw new HttpError(400, '只有自动均衡需要单独授权同组自定义上游');
  if (upstreamOrder.length) {
    if (fixedId || new Set(upstreamOrder).size !== upstreamOrder.length)
      throw new HttpError(400, '顺序路由不能包含重复上游或同时固定密钥');
    const valid = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM openai_gateway_upstreams
       WHERE user_id=? AND route_group=? AND legacy_only=0 AND id IN (SELECT value FROM json_each(?))`,
      owner,
      routeGroup,
      JSON.stringify(upstreamOrder),
    );
    if (valid?.n !== upstreamOrder.length)
      throw new HttpError(400, '顺序路由中的上游必须属于所选路由组');
    return;
  }
  if (!fixedId) return;
  const row = ownedUpstream(db, owner, fixedId);
  if (row.route_group !== routeGroup || (row.legacy_only && row.id !== previousId))
    throw new HttpError(400, '固定上游需属于所选路由组，且允许此设备使用');
}

function recover(db: Database, row: UpstreamRow) {
  const now = Date.now();
  const clear =
    "UPDATE openai_gateway_upstreams SET state='ready',state_reason=NULL,exhausted_at=NULL,cooldown_until=NULL,updated_at=?";
  if (row.state === 'exhausted' && row.organization) {
    const projectOnly = row.state_reason === 'project_spend_limit_exceeded';
    if (projectOnly && row.project) {
      db.run(
        clear +
          " WHERE user_id=? AND organization=? AND project=? AND state='exhausted' AND state_reason='project_spend_limit_exceeded'",
        now,
        row.user_id,
        row.organization,
        row.project,
      );
    } else if (!projectOnly) {
      db.run(
        clear +
          " WHERE user_id=? AND organization=? AND state='exhausted' AND COALESCE(state_reason,'')<>'project_spend_limit_exceeded'",
        now,
        row.user_id,
        row.organization,
      );
    }
  }
  db.run(clear + ' WHERE user_id=? AND id=?', now, row.user_id, row.id);
  const scope = scopeOf(row);
  if (
    (row.state === 'ready' || row.state === 'cooldown') &&
    db.get(
      'SELECT 1 FROM openai_gateway_limits WHERE user_id=? AND scope=? AND until_ms>?',
      row.user_id,
      scope,
      now,
    )
  ) {
    db.run('DELETE FROM openai_gateway_limits WHERE user_id=? AND scope=?', row.user_id, scope);
    if (row.organization)
      db.run(
        clear + " WHERE user_id=? AND organization=? AND state='cooldown'",
        now,
        row.user_id,
        row.organization,
      );
  }
}

function scopeOf(row: UpstreamRow) {
  return JSON.stringify(row.organization ? [row.organization] : [null, row.id]);
}

const modelList = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(200) })).max(10000),
});
async function probe(vault: SecretVault, row: UpstreamRow, upstream: UpstreamClient) {
  const key = readCredential(vault, row.encrypted_key);
  if (!key) throw new HttpError(503, '上游凭据无法读取，请更换 Key');
  try {
    const response = await upstream.request(row, key, 'models', AbortSignal.timeout(15_000));
    if (!response.ok) {
      await response.body?.cancel();
      if (lacksCatalog(row.base_url, response.status))
        throw new HttpError(
          502,
          '上游模型列表返回 HTTP ' +
            response.status +
            '。请核对 Base URL。若服务不提供模型列表，可手动填写可用模型。',
        );
      throw new HttpError(502, '上游模型列表返回 HTTP ' + response.status);
    }
    const { data } = modelList.parse(await readJSON(response));
    return [...new Set(data.map((entry) => entry.id))].sort();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, '无法读取上游模型列表');
  }
}

export function createPoolAdminRouter(ctx: Context, vault: SecretVault, upstream: UpstreamClient) {
  const router = Router();
  const db = ctx.db;
  router.get('/pool', (req, res) => {
    const owner = req.user!.id;
    const now = Date.now();
    const limits = new Map(
      db
        .all<{ scope: string; until_ms: number }>(
          "SELECT scope,MAX(until_ms) AS until_ms FROM openai_gateway_limits WHERE user_id=? AND model='*' AND until_ms>? GROUP BY scope",
          owner,
          now,
        )
        .map((row) => [row.scope, row.until_ms]),
    );
    const upstreams = db
      .all<UpstreamRow & { effective_state: PoolUpstream['state'] }>(
        `WITH ${cycleKeysCte} SELECT * FROM cycle_keys ORDER BY is_default DESC,created_at,id`,
        cycleWindows(now),
        owner,
      )
      .map((row) => present(row, vault, limits.get(scopeOf(row)) ?? 0, now));
    const balances = db
      .all<PoolBalance & { pauseWhenStale: number }>(
        `SELECT b.organization,b.balance_micros/1000000.0 AS balanceUsd,b.confirmed_at AS confirmedAt,
        COALESCE(p.pause_when_stale,0) AS pauseWhenStale FROM openai_gateway_balances b
        LEFT JOIN openai_gateway_balance_policies p ON p.user_id=b.user_id AND p.organization=b.organization
        WHERE b.user_id=? ORDER BY b.organization`,
        owner,
      )
      .map((b) => ({ ...b, pauseWhenStale: !!b.pauseWhenStale }));
    const devices = db
      .all<
        Omit<PoolDevice, 'upstreamOrder' | 'allowCustomUpstreams'> & {
          upstreamOrder: string;
          allowCustomUpstreams: number;
        }
      >(
        `SELECT id,name,prefix,route_group AS routeGroup,fixed_upstream_id AS fixedUpstreamId,upstream_order AS upstreamOrder,allow_custom_upstreams AS allowCustomUpstreams
       FROM openai_gateway_keys WHERE user_id=? ORDER BY created_at DESC,id`,
        owner,
      )
      .map((row) => ({
        ...row,
        upstreamOrder: JSON.parse(row.upstreamOrder) as string[],
        allowCustomUpstreams: !!row.allowCustomUpstreams,
      }));
    const balanceHistory = db.all<PoolBalance>(
      `SELECT organization,balance_micros/1000000.0 AS balanceUsd,confirmed_at AS confirmedAt FROM (
         SELECT h.*,ROW_NUMBER() OVER (PARTITION BY organization ORDER BY confirmed_at DESC) AS rn
         FROM openai_gateway_balance_history h WHERE user_id=?) WHERE rn<=5 ORDER BY confirmed_at DESC,organization`,
      owner,
    );
    const accounts = readKeyAccounts(db, owner, now);
    res.json({ upstreams, balances, balanceHistory, devices, accounts } satisfies GatewayPool);
  });
  router.post('/upstreams', (req, res) => {
    const input = settings.parse(req.body);
    const id = db.transaction(() => createUpstream(db, vault, req.user!.id, input));
    res.status(201).json({ id });
  });
  const needsReview =
    "a.ended_at IS NOT NULL AND a.status IN ('complete','cancelled','error') AND a.cost_state IN ('partial','unknown')";
  router.get('/reviews', (req, res) => {
    const owner = req.user!.id;
    const { offset, limit } = z
      .strictObject({
        offset: z.coerce.number().int().nonnegative().default(0),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      })
      .parse(req.query);
    const attempts = db.all<PoolReviewAttempt>(
      `SELECT a.id,a.upstream_id AS upstreamId,u.name AS upstreamName,
      a.device_id AS deviceId,a.model,a.ended_at AS endedAt,a.cost_state AS costState,
      a.cost_micros/1000000.0 AS estimatedUsd,a.reserved_micros/1000000.0 AS reservedUsd,a.price_version AS priceVersion
      FROM openai_gateway_attempts a JOIN openai_gateway_upstreams u ON u.id=a.upstream_id AND u.user_id=a.user_id
      WHERE a.user_id=? AND ${needsReview} ORDER BY a.ended_at DESC,a.id LIMIT ? OFFSET ?`,
      owner,
      limit,
      offset,
    );
    const total = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM openai_gateway_attempts a WHERE a.user_id=? AND ${needsReview}`,
      owner,
    )!.n;
    res.json({ attempts, total });
  });
  router.post('/reviews/:id', (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const owner = req.user!.id;
    const { amountUsd } = z.strictObject({ amountUsd: dollars }).parse(req.body);
    const micros = Math.round(amountUsd * 1e6);
    db.transaction(() => {
      const changed = db.run(
        `UPDATE openai_gateway_attempts AS a SET
        original_cost_state=cost_state,original_cost_micros=cost_micros,original_reserved_micros=reserved_micros,
        cost_micros=?,reserved_micros=0,cost_state='manual',reviewed_at=?
        WHERE a.id=? AND a.user_id=? AND ${needsReview}`,
        micros,
        Date.now(),
        id,
        owner,
      );
      if (changed.changes) return;
      const row = db.get<{ cost_state: string; cost_micros: number | null }>(
        'SELECT cost_state,cost_micros FROM openai_gateway_attempts WHERE user_id=? AND id=?',
        owner,
        id,
      );
      if (!row) throw new HttpError(404, '转发记录不存在');
      if (row.cost_state !== 'manual' || row.cost_micros !== micros)
        throw new HttpError(409, '当前记录不可核对或已按其他金额确认');
    });
    res.json({ ok: true });
  });
  router.patch('/upstreams/:id', (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const input = settings.partial().parse(req.body);
    const owner = req.user!.id;
    db.transaction(() => {
      clearRenewedQuota(db, owner);
      const row = ownedUpstream(db, owner, id);
      const baseUrl = input.baseUrl ?? row.base_url;
      const organization = input.organization ?? row.organization;
      const project = input.project ?? row.project;
      validateTarget(baseUrl, input.apiKey, organization, project);
      if (upstreamSource(baseUrl) !== upstreamSource(row.base_url))
        throw new HttpError(409, '官方和自定义上游分别授权。请添加新上游，再调整设备路由。');
      // A change of target is never permission to reuse a saved credential.
      if (
        baseUrl !== row.base_url &&
        (!input.apiKey || input.apiKey === readCredential(vault, row.encrypted_key))
      )
        throw new HttpError(400, '更换 Base URL 时请填写对应的新 API Key');
      const group = input.routeGroup ?? row.route_group;
      if (
        group !== row.route_group &&
        db.get(
          `SELECT 1 FROM openai_gateway_keys k,json_each(k.upstream_order) o WHERE k.user_id=? AND o.value=?`,
          owner,
          id,
        )
      )
        throw new HttpError(409, '请先将此上游移出设备的主备顺序，再变更路由组');
      const mode = input.budgetMode ?? (row.metered ? 'metered' : row.budget_mode);
      const resetDay = input.resetDay === undefined ? row.reset_day : input.resetDay;
      const now = Date.now();
      // Changing a blocked key's renewal day schedules a future release. An
      // earlier boundary inferred from the new day is not evidence of a refill.
      db.run(
        `UPDATE openai_gateway_upstreams SET name=?,base_url=?,organization=?,project=?,region=?,route_group=?,models_json=?,
        exhausted_at=CASE WHEN state='exhausted' AND reset_day IS NOT ? THEN ? ELSE exhausted_at END,
        weight=?,budget_micros=?,budget_mode=?,metered=?,reset_day=?,enabled=?,updated_at=? WHERE user_id=? AND id=?`,
        input.name ?? row.name,
        baseUrl,
        organization,
        project,
        input.region ?? row.region,
        group,
        input.models ? JSON.stringify([...new Set(input.models)]) : row.models_json,
        resetDay,
        now,
        input.weight ?? row.weight,
        input.monthlyBudgetUsd === undefined
          ? row.budget_micros
          : input.monthlyBudgetUsd === null
            ? null
            : Math.round(input.monthlyBudgetUsd * 1e6),
        mode === 'enforce' ? 'enforce' : 'warn',
        Number(mode === 'metered'),
        resetDay,
        Number(input.enabled ?? row.enabled),
        now,
        owner,
        id,
      );
      const moved = organization !== row.organization || project !== row.project;
      if (moved)
        db.run(
          'DELETE FROM openai_gateway_key_balances WHERE user_id=? AND upstream_id=?',
          owner,
          id,
        );
      const apiKey = input.apiKey;
      const rotated = apiKey !== undefined && apiKey !== readCredential(vault, row.encrypted_key);
      if (
        moved &&
        !rotated &&
        (organization !== row.organization || row.state_reason === 'project_spend_limit_exceeded')
      ) {
        db.run(
          `UPDATE openai_gateway_upstreams SET state='ready',state_reason=NULL,exhausted_at=NULL,cooldown_until=NULL
          WHERE user_id=? AND id=? AND state IN ('exhausted','cooldown')`,
          owner,
          id,
        );
      }
      if (rotated) rotateUpstream(db, vault, owner, id, apiKey);
      else if (moved) inheritQuota(db, owner, id, organization, project);
      if (group !== row.route_group)
        db.run(
          'UPDATE openai_gateway_keys SET route_group=? WHERE user_id=? AND fixed_upstream_id=?',
          group,
          owner,
          id,
        );
    });
    res.json({ ok: true });
  });
  router.post('/upstreams/:id/recover', (req, res) => {
    const id = z.uuid().parse(req.params.id);
    db.transaction(() => {
      const owner = req.user!.id;
      clearRenewedQuota(db, owner);
      const row = ownedUpstream(db, owner, id);
      recover(db, row);
      // Resolving a key-specific problem cannot lift a sibling's organization block.
      inheritQuota(db, owner, id, row.organization, row.project);
    });
    res.json({ ok: true });
  });
  router.post('/upstreams/:id/test', async (req, res) => {
    const row = ownedUpstream(db, req.user!.id, z.uuid().parse(req.params.id));
    res.json({ models: await probe(vault, row, upstream) });
  });
  // A standalone starting balance is a planning aid. It cannot change the
  // routing policy, reset a quota refusal or debit a shared organization twice.
  router.put('/upstreams/:id/balance', (req, res) => {
    const owner = req.user!.id;
    const id = z.uuid().parse(req.params.id);
    const { balanceUsd, confirmedAt = Date.now() } = z
      .strictObject({
        balanceUsd: dollars.nullable(),
        confirmedAt: z.number().int().min(0).max(Date.now()).optional(),
      })
      .parse(req.body);
    const row = ownedUpstream(db, owner, id);
    if (row.organization) throw new HttpError(409, '请为同一组织记录一份共享余额');
    if (balanceUsd === null)
      db.run(
        'DELETE FROM openai_gateway_key_balances WHERE user_id=? AND upstream_id=?',
        owner,
        id,
      );
    else
      db.run(
        `INSERT INTO openai_gateway_key_balances(user_id,upstream_id,balance_micros,confirmed_at)
        VALUES(?,?,?,?) ON CONFLICT(user_id,upstream_id) DO UPDATE SET
        balance_micros=excluded.balance_micros,confirmed_at=excluded.confirmed_at`,
        owner,
        id,
        Math.round(balanceUsd * 1e6),
        confirmedAt,
      );
    res.json({ ok: true });
  });
  router.put('/balances', (req, res) => {
    const {
      organization,
      balanceUsd,
      confirmedAt = Date.now(),
      pauseWhenStale,
    } = z
      .strictObject({
        organization: officialId.min(1),
        balanceUsd: dollars,
        confirmedAt: z.number().int().min(0).max(Date.now()).optional(),
        pauseWhenStale: z.boolean().optional(),
      })
      .parse(req.body);
    const args = [req.user!.id, organization, Math.round(balanceUsd * 1e6), confirmedAt] as const;
    db.transaction(() => {
      db.run(
        `INSERT INTO openai_gateway_balance_history(user_id,organization,balance_micros,confirmed_at) VALUES(?,?,?,?)
        ON CONFLICT(user_id,organization,confirmed_at) DO UPDATE SET balance_micros=excluded.balance_micros`,
        ...args,
      );
      db.run(
        `INSERT INTO openai_gateway_balances(user_id,organization,balance_micros,confirmed_at) VALUES(?,?,?,?)
        ON CONFLICT(user_id,organization) DO UPDATE SET balance_micros=excluded.balance_micros,confirmed_at=excluded.confirmed_at
        WHERE excluded.confirmed_at>=openai_gateway_balances.confirmed_at`,
        ...args,
      );
      if (pauseWhenStale !== undefined)
        db.run(
          `INSERT INTO openai_gateway_balance_policies(user_id,organization,pause_when_stale) VALUES(?,?,?)
           ON CONFLICT(user_id,organization) DO UPDATE SET pause_when_stale=excluded.pause_when_stale`,
          req.user!.id,
          organization,
          Number(pauseWhenStale),
        );
    });
    res.json({ ok: true });
  });
  router.patch('/keys/:id/route', (req, res) => {
    const owner = req.user!.id;
    const id = z.uuid().parse(req.params.id);
    const route = deviceRoute.parse(req.body);
    const { routeGroup, fixedUpstreamId, upstreamOrder, allowCustomUpstreams } = route;
    db.transaction(() => {
      const row = db.get<{ fixed_upstream_id: string | null; ordered: number }>(
        'SELECT fixed_upstream_id,json_array_length(upstream_order) AS ordered FROM openai_gateway_keys WHERE user_id=? AND id=?',
        owner,
        id,
      );
      if (!row) throw new HttpError(404, '转发 Key 不存在');
      if (row.ordered && fixedUpstreamId === null && !Object.hasOwn(req.body, 'upstreamOrder'))
        throw new HttpError(409, '此设备已设主备顺序，请明确指定上游列表或传空数组改为自动均衡');
      validateDeviceRoute(db, owner, route, row.fixed_upstream_id);
      db.run(
        'UPDATE openai_gateway_keys SET route_group=?,fixed_upstream_id=?,upstream_order=?,allow_custom_upstreams=? WHERE user_id=? AND id=?',
        routeGroup,
        fixedUpstreamId,
        JSON.stringify(upstreamOrder),
        Number(allowCustomUpstreams),
        owner,
        id,
      );
    });
    res.json({ ok: true });
  });
  return router;
}
