export type GatewayTier = 'default' | 'priority' | 'flex' | 'ultrafast';

export interface GatewayPrice {
  id: string;
  model: string;
  tier: GatewayTier;
  /** Inclusive lower bound for this rate. */
  thresholdTokens: number;
  effectiveAt: number;
  source: 'builtin' | 'local';
  /** USD per million tokens. Null denotes an unpriced cache-write component. */
  input: number;
  cached: number;
  output: number;
  write30m: number | null;
  write12h: number | null;
}
