import { createHmac } from 'node:crypto';
import { digest } from '../../kernel/crypto';
import type { Database } from '../../kernel/database';
import type { GatewayDevice } from './keys';
import type { PoolKey } from './pool-routing';

type Device = Pick<GatewayDevice, 'userId' | 'deviceId'>;
type Issuer = Pick<PoolKey, 'id' | 'encrypted_key' | 'organization' | 'project' | 'region'>;
export interface HistoryOrigin {
  id: string;
  credentialHash: string;
  organization: string;
  project: string;
  region: string;
}
const retentionMs = 30 * 24 * 3600_000;

function contentHashes(items: unknown, bearer: string) {
  const hashes = new Set<string>();
  const capture = (part: unknown) => {
    if (!part || typeof part !== 'object' || !('encrypted_content' in part)) return;
    const value = part.encrypted_content;
    if (typeof value === 'string' && value.length)
      hashes.add(
        createHmac('sha256', bearer).update('gateway-history\0').update(value).digest('hex'),
      );
  };
  if (Array.isArray(items)) {
    for (const item of items) {
      capture(item);
      if (Array.isArray(item?.content)) item.content.forEach(capture);
    }
  }
  return [...hashes];
}

export function readHistoryOrigins(db: Database, device: Device, bearer: string, input: unknown) {
  const hashes = contentHashes(input, bearer);
  const origins: HistoryOrigin[] = [];
  let unknown = 0;
  if (hashes.length) {
    // Count each unknown block once and return each distinct attested issuer once.
    const rows = db.all<HistoryOrigin & { missing: number }>(
      `SELECT o.upstream_id AS id,o.credential_hash AS credentialHash,o.organization,o.project,o.region,
        COUNT(*) FILTER (WHERE o.upstream_id IS NULL) AS missing
       FROM json_each(?) h LEFT JOIN openai_gateway_history_origins o
         ON o.user_id=? AND o.device_id=? AND o.content_hash=h.value AND o.expires_at>?
       GROUP BY o.upstream_id,o.credential_hash,o.organization,o.project,o.region`,
      JSON.stringify(hashes),
      device.userId,
      device.deviceId,
      Date.now(),
    );
    for (const { missing, ...origin } of rows) {
      if (missing) unknown += missing;
      else origins.push(origin);
    }
  }
  return { origins, unknown };
}

export function createHistoryRecorder(db: Database, device: Device, bearer: string, key: Issuer) {
  const credentialHash = digest(key.encrypted_key);
  let pruned = false;
  return (items: unknown[]) => {
    const hashes = contentHashes(items, bearer);
    if (!hashes.length) return false;
    const now = Date.now();
    if (!pruned) {
      db.run('DELETE FROM openai_gateway_history_origins WHERE expires_at<=?', now);
      pruned = true;
    }
    // A revoked device can finish an in-flight stream. Never recreate its provenance.
    db.run(
      `INSERT INTO openai_gateway_history_origins
         (user_id,device_id,content_hash,upstream_id,credential_hash,organization,project,region,expires_at)
       SELECT ?,?,value,?,?,?,?,?,? FROM json_each(?)
       WHERE EXISTS (SELECT 1 FROM openai_gateway_keys WHERE id=? AND user_id=?)
       ON CONFLICT DO UPDATE SET expires_at=excluded.expires_at
       WHERE expires_at < excluded.expires_at - 3600000`,
      device.userId,
      device.deviceId,
      key.id,
      credentialHash,
      key.organization,
      key.project,
      key.region,
      now + retentionMs,
      JSON.stringify(hashes),
      device.deviceId,
      device.userId,
    );
    return true;
  };
}
