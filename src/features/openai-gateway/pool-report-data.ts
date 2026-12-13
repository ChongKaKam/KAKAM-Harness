import { balanceStaleMs } from './pool-types';
import type { Database } from '../../kernel/database';
import type {
  GatewayPoolReport,
  PoolBalanceReport,
  PoolBreakdown,
  PoolDailyReport,
  PoolKeyReport,
  PoolReason,
} from './dashboard-types';

// The date picker limits call metrics. The balances alongside them always show current availability.
export function readPoolReport(
  db: Database,
  userId: string,
  since: number,
  until: number,
  now: number,
  hourly: boolean,
): GatewayPoolReport {
  const range = [userId, since, until] as const;
  const samples = `WITH samples AS (
    SELECT a.*,u.input_tokens,u.output_tokens,u.total_tokens,
      CASE WHEN m.cached_input_tokens BETWEEN 0 AND u.input_tokens THEN m.cached_input_tokens END AS cached,
      CASE WHEN a.status='complete' THEN m.duration_ms END AS success_ms
    FROM openai_gateway_attempts a
    LEFT JOIN usage u ON u.id=a.usage_id AND u.user_id=a.user_id
    LEFT JOIN openai_gateway_metrics m ON m.usage_id=u.id
    WHERE a.user_id=? AND a.started_at>=? AND a.started_at<? AND a.status!='pending'
  )`;
  const aggregates = `COUNT(*) AS calls,COUNT(*) FILTER (WHERE status='complete') AS succeeded,
    SUM(cost_micros)/1000000.0 AS costUsd`;
  const cacheRatio = `100.0*SUM(cached)/NULLIF(SUM(input_tokens) FILTER (WHERE cached IS NOT NULL),0) AS cacheHitRate`;
  const keyStats = db.all<PoolKeyReport>(
    `${samples} SELECT upstream_id AS id,${aggregates},${cacheRatio},
    COUNT(*) FILTER (WHERE status='error') AS failed, COUNT(*) FILTER (WHERE status='cancelled') AS cancelled,
    COUNT(*) FILTER (WHERE error_code='rate_limit_exceeded') AS rateLimited,
    SUM(estimated_input_tokens) AS estimatedInputTokens, COUNT(*) FILTER (WHERE cost_state='manual') AS manualCalls,
    COUNT(*) FILTER (WHERE cost_state='estimated') AS pricedCalls, COUNT(*) FILTER (WHERE cost_state='partial') AS partialCalls,
    COUNT(*) FILTER (WHERE cost_state='unknown') AS unknownCalls, COUNT(*) FILTER (WHERE cost_state='rejected') AS rejectedCalls,
    COUNT(cached) AS cacheSamples, COUNT(*) FILTER (WHERE cached>0) AS cacheHits,
    100.0*COUNT(*) FILTER (WHERE cached>0)/NULLIF(COUNT(cached),0) AS cacheRequestRate,
    100.0*COUNT(*) FILTER (WHERE status='complete')/COUNT(*) AS successRate,
    SUM(input_tokens) AS inputTokens,SUM(output_tokens) AS outputTokens,SUM(total_tokens) AS totalTokens,
    SUM(cached) AS cachedInputTokens, AVG(success_ms) AS averageDurationMs
    FROM samples GROUP BY upstream_id`,
    ...range,
  );
  const byKey = new Map(keyStats.map((s) => [s.id, s]));
  // Historic spend belongs to the recorded scope, even after a key moves.
  // Do not join the current key settings or require a balance snapshot.
  const organizations = db.all<GatewayPoolReport['organizations'][number]>(
    `SELECT organization,COUNT(DISTINCT upstream_id) AS keys,
       COUNT(DISTINCT NULLIF(project,'')) AS projects,COUNT(*) AS calls,
       COUNT(*) FILTER (WHERE cost_state IN ('partial','unknown')) AS unreviewedCalls,
       SUM(cost_micros)/1000000.0 AS costUsd
     FROM openai_gateway_attempts WHERE user_id=? AND started_at>=? AND started_at<? AND status!='pending'
     GROUP BY organization ORDER BY costUsd DESC,organization`,
    ...range,
  );
  const reasons = db.all<PoolReason>(
    `SELECT a.upstream_id AS id,a.error_code AS reason,COUNT(*) AS calls
      FROM openai_gateway_attempts a WHERE a.user_id=? AND a.started_at>=? AND a.started_at<?
      AND a.error_code IS NOT NULL AND EXISTS(SELECT 1 FROM openai_gateway_attempts b
        WHERE b.user_id=a.user_id AND b.request_id=a.request_id AND b.attempt_no=a.attempt_no+1)
      GROUP BY a.upstream_id,a.error_code ORDER BY calls DESC`,
    ...range,
  );
  const failovers = new Map<string, number>();
  for (const r of reasons) failovers.set(r.id, (failovers.get(r.id) ?? 0) + r.calls);
  const current = new Date(now);
  const month = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1);
  // Sum integer microdollars before conversion. Outstanding holds remain
  // distinct from spend, even for incomplete requests with a partial price.
  const billing = db.get<GatewayPoolReport['billing']>(
    `SELECT SUM(cost_micros) FILTER (WHERE started_at>=? AND started_at<? AND status!='pending')/1000000.0 AS costUsd,
       COUNT(*) FILTER (WHERE started_at>=? AND started_at<? AND cost_state IN ('partial','unknown')) AS unreviewedCalls,
       COALESCE(SUM(reserved_micros) FILTER (WHERE started_at>=?),0)/1000000.0 AS reservedUsd,
       COUNT(*) FILTER (WHERE status='pending') AS pendingCalls
     FROM openai_gateway_attempts WHERE user_id=? AND (started_at>=? OR status='pending')`,
    since,
    until,
    since,
    until,
    month,
    userId,
    Math.min(since, month),
  )!;
  const keys = db
    .all<
      Pick<
        PoolKeyReport,
        | 'id'
        | 'name'
        | 'organization'
        | 'project'
        | 'routeGroup'
        | 'status'
        | 'monthCostUsd'
        | 'budgetUsd'
        | 'remainingBudgetUsd'
        | 'reservedUsd'
        | 'lastUsedAt'
      >
    >(
      `SELECT k.id,k.name,k.organization,k.project,k.route_group AS routeGroup,CASE WHEN k.enabled=0 THEN 'disabled' WHEN k.state='cooldown' AND k.cooldown_until<=? THEN 'ready' ELSE k.state END AS status,
      k.budget_micros/1000000.0 AS budgetUsd,
      SUM(a.cost_micros) FILTER (WHERE a.started_at>=?)/1000000.0 AS monthCostUsd,
      (k.budget_micros-COALESCE(SUM(COALESCE(a.cost_micros,0)+a.reserved_micros) FILTER (WHERE a.started_at>=?),0))/1000000.0 AS remainingBudgetUsd,
      COALESCE(SUM(a.reserved_micros) FILTER (WHERE a.started_at>=?),0)/1000000.0 AS reservedUsd,
      MAX(a.started_at) AS lastUsedAt FROM openai_gateway_upstreams k
      LEFT JOIN openai_gateway_attempts a ON a.upstream_id=k.id AND a.user_id=k.user_id
      WHERE k.user_id=? GROUP BY k.id ORDER BY k.created_at,k.id`,
      now,
      month,
      month,
      month,
      userId,
    )
    .map((k) => ({
      calls: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      estimatedInputTokens: null,
      manualCalls: 0,
      pricedCalls: 0,
      partialCalls: 0,
      unknownCalls: 0,
      rejectedCalls: 0,
      cacheHits: 0,
      cacheSamples: 0,
      cacheRequestRate: null,
      cacheHitRate: null,
      successRate: null,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: null,
      averageDurationMs: null,
      costUsd: null,
      rateLimited: 0,
      ...byKey.get(k.id),
      ...k,
      failovers: failovers.get(k.id) ?? 0,
    }));
  const daily = db.all<PoolDailyReport>(
    `${samples} SELECT upstream_id AS id,${hourly ? "strftime('%Y-%m-%d %H:00',started_at/1000,'unixepoch')" : "date(started_at/1000,'unixepoch')"} AS day,
    ${aggregates},${cacheRatio} FROM samples GROUP BY upstream_id,day ORDER BY day`,
    ...range,
  );
  const models = db.all<PoolBreakdown>(
    `${samples} SELECT upstream_id AS id,model AS key,model AS name,${aggregates}
    FROM samples GROUP BY upstream_id,model ORDER BY calls DESC,name`,
    ...range,
  );
  const devices = db.all<PoolBreakdown>(
    `${samples} SELECT s.upstream_id AS id,s.device_id AS key,
    COALESCE(k.name,'已撤销设备 '||substr(s.device_id,1,8)) AS name,${aggregates}
    FROM samples s LEFT JOIN openai_gateway_keys k ON k.id=s.device_id AND k.user_id=s.user_id
    GROUP BY s.upstream_id,s.device_id ORDER BY calls DESC,name`,
    ...range,
  );
  // Attribute the device request to its first attempt, even if the last attempt crosses midnight.
  const logical = db.get<{ logicalRequests: number; logicalSucceeded: number }>(
    `SELECT COUNT(*) AS logicalRequests, COUNT(*) FILTER (WHERE last.status='complete') AS logicalSucceeded
    FROM openai_gateway_attempts first JOIN openai_gateway_attempts last ON last.id=(
      SELECT id FROM openai_gateway_attempts b WHERE b.request_id=first.request_id AND b.user_id=first.user_id ORDER BY attempt_no DESC LIMIT 1)
    WHERE first.user_id=? AND first.started_at>=? AND first.started_at<? AND first.attempt_no=1 AND last.status!='pending'`,
    ...range,
  )!;
  const { unattributedCalls } = db.get<{ unattributedCalls: number }>(
    `SELECT COUNT(*) AS unattributedCalls FROM usage u
    JOIN openai_gateway_metrics m ON m.usage_id=u.id WHERE u.user_id=? AND u.created_at>=? AND u.created_at<?
    AND NOT EXISTS(SELECT 1 FROM openai_gateway_attempts a WHERE a.usage_id=u.id AND a.user_id=u.user_id)`,
    userId,
    new Date(since).toISOString(),
    new Date(until).toISOString(),
  )!;
  const balances = db.all<
    Omit<PoolBalanceReport, 'stale' | 'pauseWhenStale'> & { pauseWhenStale: number }
  >(
    `SELECT b.organization,COALESCE(p.pause_when_stale,0) AS pauseWhenStale,b.confirmed_at AS confirmedAt,b.balance_micros/1000000.0 AS balanceUsd,
    (b.balance_micros-COALESCE(SUM(COALESCE(a.cost_micros,0)+a.reserved_micros),0))/1000000.0 AS estimatedRemainingUsd,
    COALESCE(SUM(a.reserved_micros),0)/1000000.0 AS reservedUsd,
    COUNT(a.id) FILTER (WHERE a.cost_state IN ('partial','unknown','pending')) AS unknownCalls
    FROM openai_gateway_balances b LEFT JOIN openai_gateway_balance_policies p ON p.user_id=b.user_id AND p.organization=b.organization
    LEFT JOIN openai_gateway_attempts a ON a.user_id=b.user_id AND a.organization=b.organization
      AND (a.started_at>=b.confirmed_at OR a.status='pending' OR a.ended_at>=b.confirmed_at)
    WHERE b.user_id=? GROUP BY b.organization ORDER BY b.organization`,
    userId,
  );
  return {
    granularity: hourly ? 'hour' : 'day',
    keys,
    billing,
    organizations,
    models,
    devices,
    daily,
    balances: balances.map((b) => ({
      ...b,
      stale: b.confirmedAt < now - balanceStaleMs,
      pauseWhenStale: Boolean(b.pauseWhenStale),
    })),
    reasons,
    unattributedCalls,
    ...logical,
    failovers: reasons.reduce((sum, r) => sum + r.calls, 0),
  };
}
