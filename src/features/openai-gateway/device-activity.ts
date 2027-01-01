import type { Database } from '../../kernel/database';
import { HttpError } from '../../kernel/http';
import type { GatewayDevice } from './keys';
import type { DeviceActivity, RecentAttempt } from './dashboard-types';
import { PoolUnavailable } from './pool-routing';
import { GatewayInputError } from './request-validation';

// One row per kind, no input, headers, URLs or free-form messages. A device
// revoked while a catalog operation is in flight cannot recreate its activity.
export function recordActivity(
  db: Database,
  device: GatewayDevice,
  kind: 'check' | 'models' | 'blocked',
  status: number,
  reason?: string,
) {
  db.run(
    `INSERT INTO openai_gateway_device_activity(user_id,device_id,kind,occurred_at,http_status,reason)
     SELECT user_id,id,?,?,?,? FROM openai_gateway_keys WHERE user_id=? AND id=?
     ON CONFLICT(user_id,device_id,kind) DO UPDATE SET occurred_at=excluded.occurred_at,
       http_status=excluded.http_status,reason=excluded.reason`,
    kind,
    Date.now(),
    status,
    reason ?? null,
    device.userId,
    device.deviceId,
  );
}

export function recordRefusal(db: Database, device: GatewayDevice, error: unknown) {
  const status = error instanceof HttpError ? error.status : 502;
  const reason =
    error instanceof GatewayInputError
      ? error.code
      : error instanceof PoolUnavailable
        ? error.reason
        : status === 404
          ? 'model_unavailable'
          : status === 429
            ? 'concurrency_limit'
            : 'gateway_error';
  recordActivity(db, device, 'blocked', status, reason);
}

export function readDeviceActivity(db: Database, owner: string, since: number, until: number) {
  const rows = db.all<
    Omit<DeviceActivity, 'upstreamOrder' | 'allowCustomUpstreams'> & {
      upstreamOrder: string;
      allowCustomUpstreams: number;
    }
  >(
    `SELECT k.id,k.name,k.route_group AS routeGroup,k.fixed_upstream_id AS fixedUpstreamId,
      k.upstream_order AS upstreamOrder,k.allow_custom_upstreams AS allowCustomUpstreams,
      c.occurred_at AS checkedAt,m.occurred_at AS listedAt,b.occurred_at AS blockedAt,
      b.http_status AS blockStatus,b.reason AS blockReason,
      MAX(a.started_at) AS lastDispatchAt,
      (SELECT upstream_id FROM openai_gateway_attempts t WHERE t.user_id=k.user_id AND t.device_id=k.id
        ORDER BY started_at DESC,rowid DESC LIMIT 1) AS lastUpstreamId,
      COUNT(a.id) FILTER (WHERE a.status!='pending' AND a.started_at>=? AND a.started_at<?) AS calls,
      SUM(a.cost_micros) FILTER (WHERE a.status!='pending' AND a.started_at>=? AND a.started_at<?)/1000000.0 AS costUsd,
      COUNT(a.id) FILTER (WHERE a.status!='pending') AS lifetimeCalls,
      SUM(a.cost_micros) FILTER (WHERE a.status!='pending')/1000000.0 AS lifetimeCostUsd,
      COUNT(a.id) FILTER (WHERE a.cost_state IN ('partial','unknown')) AS incompleteCalls,
      COUNT(a.id) FILTER (WHERE a.status='pending') AS pendingCalls
    FROM openai_gateway_keys k
    LEFT JOIN openai_gateway_device_activity c ON c.user_id=k.user_id AND c.device_id=k.id AND c.kind='check'
    LEFT JOIN openai_gateway_device_activity m ON m.user_id=k.user_id AND m.device_id=k.id AND m.kind='models'
    LEFT JOIN openai_gateway_device_activity b ON b.user_id=k.user_id AND b.device_id=k.id AND b.kind='blocked'
    LEFT JOIN openai_gateway_attempts a ON a.user_id=k.user_id AND a.device_id=k.id
    WHERE k.user_id=? GROUP BY k.id ORDER BY k.created_at DESC,k.id`,
    since,
    until,
    since,
    until,
    owner,
  );
  return rows.map((row): DeviceActivity => ({
    ...row,
    upstreamOrder: JSON.parse(row.upstreamOrder),
    allowCustomUpstreams: Boolean(row.allowCustomUpstreams),
  }));
}

// Limit per upstream so a busy key cannot push its quieter siblings off the list.
export function readRecentAttempts(db: Database, owner: string) {
  return db.all<RecentAttempt>(
    `SELECT a.request_id AS requestId,a.attempt_no AS attemptNo,a.upstream_id AS upstreamId,
      a.device_id AS deviceId,a.started_at AS startedAt,a.model,a.status,a.error_code AS errorCode,
      a.cost_state AS costState,a.cost_micros/1000000.0 AS costUsd,u.total_tokens AS totalTokens
    FROM openai_gateway_upstreams k
    JOIN openai_gateway_attempts a ON a.rowid IN (
      SELECT t.rowid FROM openai_gateway_attempts t WHERE t.upstream_id=k.id AND t.user_id=k.user_id
      ORDER BY t.started_at DESC,t.rowid DESC LIMIT 5)
    LEFT JOIN usage u ON u.id=a.usage_id AND u.user_id=a.user_id
    WHERE k.user_id=? ORDER BY a.started_at DESC,a.rowid DESC`,
    owner,
  );
}
