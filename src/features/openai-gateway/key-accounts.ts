import type { Database } from '../../kernel/database';
import type { KeyAccount } from './pool-types';

export function monthStart(now: number) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

// Keep current balances and lifetime coverage independent of the chart window.
// Finished calls can retain a risk estimate for hard limits. This is never a charge.
export function readKeyAccounts(db: Database, userId: string, now: number) {
  return db.all<KeyAccount>(
    `WITH ledger AS (
      SELECT k.id,k.name,k.organization,k.project,k.route_group AS routeGroup,k.budget_mode AS budgetMode,
        CASE WHEN k.enabled=0 THEN 'disabled' WHEN k.state IN ('ready','cooldown')
          THEN CASE WHEN MAX(COALESCE(k.cooldown_until,0),COALESCE(l.until_ms,0))>? THEN 'cooldown' ELSE 'ready' END
          ELSE k.state END AS status,
        k.budget_micros AS budget, b.balance_micros AS balance,b.confirmed_at AS confirmedAt,
        MAX(a.started_at) AS lastUsedAt,
        COUNT(a.id) FILTER (WHERE a.status!='pending') AS lifetimeCalls,
        SUM(a.cost_micros) FILTER (WHERE a.status!='pending')/1000000.0 AS lifetimeCostUsd,
        COUNT(a.id) FILTER (WHERE a.cost_state IN ('unknown','partial')) AS lifetimeIncompleteCalls,
        COUNT(a.id) FILTER (WHERE a.status='pending') AS pendingCalls,
        COUNT(a.id) FILTER (WHERE a.status!='pending' AND a.started_at>=m.start) AS monthCalls,
        COUNT(a.id) FILTER (WHERE a.cost_state IN ('unknown','partial') AND a.started_at>=m.start) AS monthIncompleteCalls,
        SUM(a.cost_micros) FILTER (WHERE a.status!='pending' AND a.started_at>=m.start) AS spent,
        COALESCE(SUM(a.reserved_micros) FILTER (WHERE a.status='pending' AND a.started_at>=m.start),0) AS live,
        COALESCE(SUM(a.reserved_micros) FILTER (WHERE a.status!='pending' AND a.started_at>=m.start),0) AS risk,
        COALESCE(SUM(CASE WHEN a.status='pending' THEN a.reserved_micros ELSE a.cost_micros END)
          FILTER (WHERE a.started_at>=b.confirmed_at OR a.ended_at>=b.confirmed_at OR a.status='pending'),0) AS sinceBalance,
        COUNT(a.id) FILTER (WHERE a.cost_state IN ('unknown','partial') AND
          (a.started_at>=b.confirmed_at OR a.ended_at>=b.confirmed_at)) AS balanceIncompleteCalls
      FROM openai_gateway_upstreams k CROSS JOIN (SELECT ? AS start) m
      LEFT JOIN openai_gateway_limits l ON l.user_id=k.user_id AND l.model='*'
        AND l.scope=CASE WHEN k.organization='' THEN json_array(NULL,k.id) ELSE json_array(k.organization) END
      LEFT JOIN openai_gateway_key_balances b ON b.user_id=k.user_id AND b.upstream_id=k.id AND k.organization=''
      LEFT JOIN openai_gateway_attempts a ON a.user_id=k.user_id AND a.upstream_id=k.id
      WHERE k.user_id=? GROUP BY k.id ORDER BY k.created_at,k.id
    ) SELECT id,name,organization,project,routeGroup,status,lastUsedAt,lifetimeCalls,lifetimeCostUsd,
      lifetimeIncompleteCalls,pendingCalls,monthCalls,monthIncompleteCalls,spent/1000000.0 AS monthCostUsd,
      budget/1000000.0 AS budgetUsd,budgetMode,live/1000000.0 AS reservedUsd,risk/1000000.0 AS uncertainUsd,
      (budget-COALESCE(spent,0)-live-CASE WHEN budgetMode='enforce' THEN risk ELSE 0 END)/1000000.0 AS remainingBudgetUsd,
      balance/1000000.0 AS balanceUsd,confirmedAt,(balance-sinceBalance)/1000000.0 AS estimatedRemainingUsd,balanceIncompleteCalls
    FROM ledger`,
    now,
    monthStart(now),
    userId,
  );
}
