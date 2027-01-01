import type { Database } from '../../kernel/database';

const beijingOffset = 8 * 60 * 60 * 1000;

export function billingCycle(now: number, resetDay: number | null) {
  // Unconfigured keys retain their original UTC calendar month. Clamp each
  // boundary independently so February never shifts a March 31 renewal.
  const offset = resetDay === null ? 0 : beijingOffset;
  const local = new Date(now + offset);
  const year = local.getUTCFullYear();
  const boundary = (month: number) => {
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(year, month, Math.min(resetDay ?? 1, last)) - offset;
  };
  const month = local.getUTCMonth();
  const current = boundary(month);
  return now < current
    ? { cycleStartedAt: boundary(month - 1), nextResetAt: current }
    : { cycleStartedAt: current, nextResetAt: boundary(month + 1) };
}

// One bounded set of boundaries for all keys in a query. Slot 0 is the legacy schedule.
export function cycleWindows(now: number) {
  return JSON.stringify(
    Array.from({ length: 32 }, (_, day) => {
      const { cycleStartedAt, nextResetAt } = billingCycle(now, day || null);
      return [cycleStartedAt, nextResetAt];
    }),
  );
}

// Bind cycleWindows(now), owner. A shared rejection can expire only after every
// affected credential has crossed its configured renewal, including in other groups.
export const cycleKeysCte = `scheduled_keys AS (
  SELECT u.*,w.value->>0 AS cycle_start,w.value->>1 AS next_reset_at,
    CASE WHEN u.metered THEN 'metered' ELSE u.budget_mode END AS effective_budget_mode
  FROM openai_gateway_upstreams u JOIN json_each(?) w ON w.key=COALESCE(u.reset_day,0)
  WHERE u.user_id=?
), cycle_keys AS (
  SELECT k.*,CASE WHEN k.state='exhausted' AND k.reset_day IS NOT NULL AND k.exhausted_at<k.cycle_start
    AND NOT EXISTS (
      SELECT 1 FROM scheduled_keys sibling
      WHERE k.organization<>'' AND sibling.organization=k.organization AND sibling.state='exhausted'
        AND (k.state_reason='project_spend_limit_exceeded')=(sibling.state_reason='project_spend_limit_exceeded')
        AND (k.state_reason<>'project_spend_limit_exceeded' OR (k.project<>'' AND k.project=sibling.project))
        AND (sibling.reset_day IS NULL OR sibling.exhausted_at IS NULL OR sibling.exhausted_at>=sibling.cycle_start)
    ) THEN 'ready' ELSE k.state END AS effective_state
  FROM scheduled_keys k
)`;

// Bind now - balanceStaleMs, owner. The snapshot and its charges span routing groups.
export const organizationBalancesCte = `organization_estimates AS (
  SELECT b.organization,CASE WHEN p.pause_when_stale=1 AND b.confirmed_at<? THEN 1 ELSE 0 END AS paused,
    b.balance_micros-COALESCE(SUM(COALESCE(a.cost_micros,0)+a.reserved_micros),0) AS remaining
  FROM openai_gateway_balances b LEFT JOIN openai_gateway_balance_policies p
    ON p.user_id=b.user_id AND p.organization=b.organization
  LEFT JOIN openai_gateway_attempts a
    ON a.user_id=b.user_id AND a.organization=b.organization
    AND (a.started_at>=b.confirmed_at OR a.status='pending' OR a.ended_at>=b.confirmed_at)
  WHERE b.user_id=? GROUP BY b.organization
), balances AS (
  SELECT organization,paused,remaining,CASE WHEN paused THEN 0 ELSE remaining END AS balance
  FROM organization_estimates
)`;

// Resolve completed cycles before changes to shared blocks so changing the schedule
// cannot bring back an old refusal. Read-only paths use the same computed state.
export function clearRenewedQuota(db: Database, owner: string) {
  db.run(
    `WITH ${cycleKeysCte}
     UPDATE openai_gateway_upstreams SET state='ready',state_reason=NULL,exhausted_at=NULL
     WHERE user_id=? AND id IN (SELECT id FROM cycle_keys WHERE state='exhausted' AND effective_state='ready')`,
    cycleWindows(Date.now()),
    owner,
    owner,
  );
}
