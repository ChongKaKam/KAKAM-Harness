import { readPoolReport } from './pool-report-data';
import { z } from 'zod';
import type { Database } from '../../kernel/database';
import type {
  GatewayDashboard,
  GatewayDashboardDays,
  GatewayDashboardMetrics,
} from './dashboard-types';

const dayMs = 86_400_000;
const dayCounts = { '1': 1, '7': 7, '30': 30, '90': 90 } as const;
export const dashboardQuery = z
  .strictObject({
    days: z
      .enum(['1', '7', '30', '90'])
      .default('7')
      .transform((days) => dayCounts[days]),
    from: z.iso.date().optional(),
    until: z.iso.date().optional(),
  })
  .refine(
    ({ from, until }) =>
      (from === undefined && until === undefined) ||
      (!!from && !!until && from <= until && Date.parse(until) - Date.parse(from) < 366 * dayMs),
    '自选区间需同时提供起止日期，最多 366 天。',
  );

// A period and a UTC day use the same sample definitions. NULL token sums mean
// nothing was reported; SUM includes genuine zeros.
const aggregates = `
  COUNT(*) AS calls,
  COUNT(*) FILTER (WHERE status='complete') AS succeeded,
  COUNT(*) FILTER (WHERE status='error') AS failed,
  COUNT(*) FILTER (WHERE status='cancelled') AS cancelled,
  SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
  SUM(total_tokens) AS totalTokens, COUNT(total_tokens) AS tokenSamples,
  SUM(cached) AS cachedInputTokens,
  SUM(input_tokens) FILTER (WHERE cached IS NOT NULL) AS cacheSampleInputTokens,
  COUNT(cached) AS cacheSamples,
  AVG(success_ms) AS averageDurationMs, COUNT(success_ms) AS durationSamples`;

type Counts = Omit<GatewayDashboardMetrics, 'successRate' | 'cacheHitRate'>;

function withRates(metrics: Counts): GatewayDashboardMetrics {
  return {
    ...metrics,
    successRate: metrics.calls ? (100 * metrics.succeeded) / metrics.calls : null,
    cacheHitRate:
      metrics.cacheSampleInputTokens && metrics.cachedInputTokens !== null
        ? (100 * metrics.cachedInputTokens) / metrics.cacheSampleInputTokens
        : null,
  };
}

export function readGatewayDashboard(
  db: Database,
  userId: string,
  days: GatewayDashboardDays,
  from?: string,
  end?: string,
): GatewayDashboard {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const now = Date.now();
  const since = from
    ? Date.parse(from)
    : days === 1
      ? now - dayMs
      : today.getTime() - (days - 1) * dayMs;
  const until = end ? Date.parse(end) + dayMs : days === 1 ? now + 1 : today.getTime() + dayMs;
  const hourly = days === 1 && !from;
  const bucketMs = hourly ? 3600000 : dayMs;
  const firstDay = Math.floor(since / bucketMs) * bucketMs;
  const bucketCount = Math.ceil((until - firstDay) / bucketMs);

  // Use dispatch time throughout this dashboard. Only records predating the
  // attempt ledger have to fall back to the completion timestamp.
  const samples = `WITH samples AS (
    SELECT ${hourly ? "strftime('%Y-%m-%d %H:00',a.started_at/1000,'unixepoch')" : "date(a.started_at/1000,'unixepoch')"} AS day,
      a.status,u.input_tokens,u.output_tokens,u.total_tokens,
      CASE WHEN m.cached_input_tokens BETWEEN 0 AND u.input_tokens THEN m.cached_input_tokens END AS cached,
      CASE WHEN a.status='complete' THEN m.duration_ms END AS success_ms
    FROM openai_gateway_attempts a LEFT JOIN usage u ON u.id=a.usage_id AND u.user_id=a.user_id
    LEFT JOIN openai_gateway_metrics m ON m.usage_id=u.id
    WHERE a.user_id=? AND a.started_at>=? AND a.started_at<? AND a.status!='pending'
    UNION ALL
    SELECT ${hourly ? "strftime('%Y-%m-%d %H:00', u.created_at)" : 'substr(u.created_at,1,10)'} AS day, u.status, u.input_tokens, u.output_tokens, u.total_tokens,
      CASE WHEN m.cached_input_tokens BETWEEN 0 AND u.input_tokens THEN m.cached_input_tokens END AS cached,
      CASE WHEN u.status='complete' THEN m.duration_ms END AS success_ms
    FROM usage u JOIN openai_gateway_metrics m ON m.usage_id=u.id
    WHERE u.user_id=? AND u.created_at>=? AND u.created_at<?
      AND u.status IN ('complete','error','cancelled')
      AND NOT EXISTS (SELECT 1 FROM openai_gateway_attempts a WHERE a.user_id=u.user_id AND a.usage_id=u.id)
  )`;
  // Also aggregate an empty set for calendar days with no calls. This preserves
  // the distinction between zero calls and an unknown token count.
  const rows = db.all<Counts & { day: string }>(
    `${samples}
      SELECT day, ${aggregates} FROM samples GROUP BY day
      UNION ALL SELECT 'total', ${aggregates} FROM samples
      UNION ALL SELECT 'empty', ${aggregates} FROM samples WHERE 0`,
    userId,
    since,
    until,
    userId,
    new Date(since).toISOString(),
    new Date(until).toISOString(),
  );
  const buckets = new Map(rows.map(({ day, ...counts }) => [day, withRates(counts)]));
  const daily = Array.from({ length: bucketCount }, (_, offset) => {
    const timestamp = new Date(firstDay + offset * bucketMs).toISOString();
    const day = hourly ? timestamp.slice(0, 13).replace('T', ' ') + ':00' : timestamp.slice(0, 10);
    return { day, ...(buckets.get(day) ?? buckets.get('empty')!) };
  });
  return {
    days,
    granularity: hourly ? 'hour' : 'day',
    totals: buckets.get('total')!,
    daily,
    pool: readPoolReport(db, userId, since, until, now, hourly),
  };
}
