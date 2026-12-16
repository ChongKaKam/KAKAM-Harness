export interface PoolUpstream {
  id: string;
  name: string;
  organization: string;
  project: string;
  region: string;
  routeGroup: string;
  models: string[];
  weight: number;
  monthlyBudgetUsd: number | null;
  budgetMode: 'warn' | 'enforce';
  enabled: boolean;
  state: 'ready' | 'exhausted' | 'invalid' | 'cooldown';
  stateReason: string | null;
  cooldownUntil: number | null;
  createdAt: number;
  updatedAt: number;
  isDefault: boolean;
  legacyOnly: boolean;
  maskedKey: string;
}

export const balanceStaleMs = 30 * 24 * 60 * 60 * 1000;

export interface PoolBalance {
  organization: string;
  balanceUsd: number;
  confirmedAt: number;
}

export interface PoolBalancePolicySnapshot extends PoolBalance {
  pauseWhenStale: boolean;
}

export interface PoolReviewAttempt {
  id: string;
  upstreamId: string;
  upstreamName: string;
  deviceId: string;
  model: string;
  endedAt: number;
  costState: 'partial' | 'unknown';
  estimatedUsd: number | null;
  reservedUsd: number;
  priceVersion: string | null;
}

export interface PoolDevice {
  id: string;
  name: string;
  prefix: string;
  routeGroup: string;
  fixedUpstreamId: string | null;
}

export interface KeyAccount {
  id: string;
  name: string;
  routeGroup: string;
  organization: string;
  project: string;
  status: string;
  lastUsedAt: number | null;
  lifetimeCalls: number;
  lifetimeCostUsd: number | null;
  lifetimeIncompleteCalls: number;
  monthCalls: number;
  monthIncompleteCalls: number;
  monthCostUsd: number | null;
  budgetUsd: number | null;
  budgetMode: PoolUpstream['budgetMode'];
  remainingBudgetUsd: number | null;
  pendingCalls: number;
  reservedUsd: number;
  uncertainUsd: number;
  balanceUsd: number | null;
  confirmedAt: number | null;
  estimatedRemainingUsd: number | null;
  balanceIncompleteCalls: number;
}

export interface GatewayPool {
  accounts: KeyAccount[];
  upstreams: PoolUpstream[];
  balances: PoolBalancePolicySnapshot[];
  balanceHistory: PoolBalance[];
  devices: PoolDevice[];
}
