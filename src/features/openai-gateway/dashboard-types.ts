import type { KeyAccount } from './pool-types';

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

export interface PoolKeyReport extends KeyAccount {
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
  uncertainUsd: number;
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
export interface DeviceActivity {
  id: string;
  name: string;
  routeGroup: string;
  fixedUpstreamId: string | null;
  upstreamOrder: string[];
  allowCustomUpstreams: boolean;
  lastUpstreamId: string | null;
  lastDispatchAt: number | null;
  checkedAt: number | null;
  listedAt: number | null;
  blockedAt: number | null;
  blockReason: string | null;
  blockStatus: number | null;
  calls: number;
  costUsd: number | null;
  lifetimeCalls: number;
  lifetimeCostUsd: number | null;
  incompleteCalls: number;
  pendingCalls: number;
}
export interface RecentAttempt {
  requestId: string;
  attemptNo: number;
  deviceId: string;
  upstreamId: string;
  model: string;
  startedAt: number;
  status: 'pending' | 'complete' | 'cancelled' | 'error';
  errorCode: string | null;
  totalTokens: number | null;
  costState: 'pending' | 'estimated' | 'manual' | 'partial' | 'unknown' | 'rejected';
  costUsd: number | null;
}
export interface GatewayPoolReport {
  granularity?: 'day' | 'hour';
  keys: PoolKeyReport[];
  billing: {
    costUsd: number | null;
    unreviewedCalls: number;
    reservedUsd: number;
    uncertainUsd: number;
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
  deviceActivity: DeviceActivity[];
  recentAttempts: RecentAttempt[];
  incompleteReasons: PoolReason[];
  reasons: PoolReason[];
}
