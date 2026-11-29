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

export interface GatewayPool {
  upstreams: PoolUpstream[];
  balances: PoolBalancePolicySnapshot[];
  balanceHistory: PoolBalance[];
  devices: PoolDevice[];
}
