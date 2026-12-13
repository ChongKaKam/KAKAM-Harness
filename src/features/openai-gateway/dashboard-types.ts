export type GatewayDashboardDays = 1 | 7 | 30 | 90;

export interface GatewayDashboardMetrics {
  calls: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  successRate: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokenSamples: number;
  cachedInputTokens: number | null;
  cacheSampleInputTokens: number | null;
  cacheSamples: number;
  cacheHitRate: number | null;
  averageDurationMs: number | null;
  durationSamples: number;
}

export interface GatewayDashboard {
  granularity?: 'day' | 'hour';
  days: GatewayDashboardDays;
  pool?: GatewayPoolReport;
  totals: GatewayDashboardMetrics;
  daily: (GatewayDashboardMetrics & { day: string })[];
}

export interface PoolKeyReport {
  id: string;
  name: string;
  organization: string;
  project: string;
  routeGroup: string;
  status: string;
  calls: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  successRate: number | null;
  cacheHits: number;
  cacheSamples: number;
  cacheRequestRate: number | null;
  cacheHitRate: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
  averageDurationMs: number | null;
  costUsd: number | null;
  estimatedInputTokens: number | null;
  manualCalls: number;
  pricedCalls: number;
  partialCalls: number;
  unknownCalls: number;
  rejectedCalls: number;
  monthCostUsd: number | null;
  budgetUsd: number | null;
  remainingBudgetUsd: number | null;
  reservedUsd: number;
  lastUsedAt: number | null;
  rateLimited: number;
  failovers: number;
}
export interface PoolBalanceReport {
  stale: boolean;
  pauseWhenStale: boolean;
  organization: string;
  confirmedAt: number;
  balanceUsd: number;
  estimatedRemainingUsd: number;
  reservedUsd: number;
  unknownCalls: number;
}
export interface PoolDailyReport {
  id: string;
  day: string;
  calls: number;
  succeeded: number;
  costUsd: number | null;
  cacheHitRate: number | null;
}
export interface PoolBreakdown {
  id: string;
  key: string;
  name: string;
  calls: number;
  succeeded: number;
  costUsd: number | null;
}
export interface PoolReason {
  id: string;
  reason: string;
  calls: number;
}
export interface GatewayPoolReport {
  granularity?: 'day' | 'hour';
  keys: PoolKeyReport[];
  billing: {
    costUsd: number | null;
    unreviewedCalls: number;
    reservedUsd: number;
    pendingCalls: number;
  };
  organizations: {
    organization: string;
    keys: number;
    projects: number;
    calls: number;
    unreviewedCalls: number;
    costUsd: number | null;
  }[];
  logicalRequests: number;
  logicalSucceeded: number;
  failovers: number;
  unattributedCalls: number;
  balances: PoolBalanceReport[];
  daily: PoolDailyReport[];
  models: PoolBreakdown[];
  devices: PoolBreakdown[];
  reasons: PoolReason[];
}
