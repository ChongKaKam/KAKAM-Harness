import { randomBytes, randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import { Router } from 'express';
import { z } from 'zod';
import { digest, type SecretVault } from '../../kernel/crypto';
import { HttpError, requireAdmin } from '../../kernel/http';
import { dashboardQuery, readGatewayDashboard } from './dashboard-data';
import { catalogKeys } from './pool-routing';
import { officialBaseUrl } from './pool-types';
import type { UpstreamClient } from './upstream';
import {
  apiKeySchema,
  createPoolAdminRouter,
  createUpstream,
  deviceRoute,
  readCredential,
  rotateUpstream,
  validateDeviceRoute,
} from './pool-admin';

export { readCredential };

export interface GatewayDevice {
  userId: string;
  deviceId: string;
  routeGroup: string;
  fixedUpstreamId: string | null;
  upstreamOrder: string[];
  allowCustomUpstreams: boolean;
}

function configuredUpstreams(ctx: Context, vault: SecretVault, owner: string) {
  return ctx.db
    .all<{ id: string; encrypted_key: string; base_url: string; route_group: string }>(
      `SELECT id,encrypted_key,base_url,route_group FROM openai_gateway_upstreams
     WHERE user_id=? AND enabled=1 AND legacy_only=0
     ORDER BY (route_group='default') DESC,is_default DESC,created_at,id`,
      owner,
    )
    .filter((row) => !!readCredential(vault, row.encrypted_key));
}

export function resolveGatewayDevice(ctx: Context, authorization?: string): GatewayDevice {
  const token = /^Bearer (dsk_[\w-]{43})$/i.exec(authorization ?? '')?.[1];
  const row =
    token &&
    ctx.db.get<
      Omit<GatewayDevice, 'upstreamOrder' | 'allowCustomUpstreams'> & {
        upstreamOrder: string;
        allowCustomUpstreams: number;
      }
    >(
      `SELECT k.user_id AS userId,k.id AS deviceId,k.route_group AS routeGroup,k.fixed_upstream_id AS fixedUpstreamId,
      k.upstream_order AS upstreamOrder,k.allow_custom_upstreams AS allowCustomUpstreams
    FROM openai_gateway_keys k JOIN users u ON u.id=k.user_id WHERE k.key_hash=? AND u.active=1 AND u.role='admin'`,
      digest(token),
    );
  if (!row) throw new HttpError(401, '转发 Key 无效或已撤销');
  return {
    ...row,
    upstreamOrder: JSON.parse(row.upstreamOrder),
    allowCustomUpstreams: !!row.allowCustomUpstreams,
  };
}

// Synchronous lookup retained for callers that explicitly request one gateway credential.
export function resolveGatewayKey(ctx: Context, vault: SecretVault, authorization?: string) {
  const device = resolveGatewayDevice(ctx, authorization);
  const row = catalogKeys(ctx.db, device)[0];
  const apiKey = readCredential(vault, row?.encrypted_key);
  if (!apiKey) throw new HttpError(503, '请在转发设置中配置上游 API Key');
  return {
    userId: device.userId,
    apiKey,
    ...(row.base_url !== officialBaseUrl && { baseUrl: row.base_url }),
  };
}

export function createKeyRouter(ctx: Context, vault: SecretVault, upstream: UpstreamClient) {
  const router = Router();
  const root = '/admin/openai-gateway';
  router.use(root, requireAdmin, (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(root, createPoolAdminRouter(ctx, vault, upstream));
  router.get(root + '/dashboard', (req, res) => {
    const { days, from, until } = dashboardQuery.parse(req.query);
    res.json(readGatewayDashboard(ctx.db, req.user!.id, days, from, until));
  });
  router.get(root, (req, res) => {
    const userId = req.user!.id;
    const keys = ctx.db.all(
      `SELECT id,name,prefix,created_at AS createdAt FROM openai_gateway_keys
        WHERE user_id=? ORDER BY created_at DESC,id`,
      userId,
    );
    res.json({ configured: configuredUpstreams(ctx, vault, userId).length > 0, keys });
  });
  router.put(root + '/config', (req, res) => {
    const { apiKey } = z.strictObject({ apiKey: apiKeySchema }).parse(req.body);
    const owner = req.user!.id;
    ctx.db.transaction(() => {
      const existing = ctx.db.get<{ id: string; route_group: string }>(
        'SELECT id,route_group FROM openai_gateway_upstreams WHERE user_id=? AND is_default=1 AND base_url=?',
        owner,
        officialBaseUrl,
      );
      if (existing) {
        rotateUpstream(ctx.db, vault, owner, existing.id, apiKey);
        ctx.db.run(
          'UPDATE openai_gateway_upstreams SET enabled=1 WHERE user_id=? AND id=?',
          owner,
          existing.id,
        );
      } else createUpstream(ctx.db, vault, owner, { name: '默认 OpenAI Key', apiKey });
      // The original settings action explicitly replaced device-specific legacy credentials.
      ctx.db.run(
        `UPDATE openai_gateway_keys SET fixed_upstream_id=NULL,route_group=?
        WHERE user_id=? AND fixed_upstream_id IN (SELECT id FROM openai_gateway_upstreams WHERE user_id=? AND legacy_only=1)`,
        existing?.route_group ?? 'default',
        owner,
        owner,
      );
      ctx.db.run(
        "UPDATE openai_gateway_upstreams SET enabled=0,encrypted_key='' WHERE user_id=? AND legacy_only=1",
        owner,
      );
    });
    res.json({ ok: true });
  });
  router.post(root + '/keys', (req, res) => {
    const {
      name,
      routeGroup,
      fixedUpstreamId,
      upstreamOrder = [],
      allowCustomUpstreams = false,
    } = deviceRoute
      .partial()
      .extend({
        name: z.string().trim().min(1).max(80),
      })
      .parse(req.body);
    const userId = req.user!.id;
    const candidates = configuredUpstreams(ctx, vault, userId);
    if (!candidates.length) throw new HttpError(400, '请先配置上游 API Key');
    const group =
      routeGroup ??
      candidates.find((c) => c.id === (fixedUpstreamId ?? upstreamOrder[0]))?.route_group ??
      candidates[0].route_group;
    validateDeviceRoute(ctx.db, userId, {
      routeGroup: group,
      fixedUpstreamId: fixedUpstreamId ?? null,
      upstreamOrder,
      allowCustomUpstreams,
    });
    if (
      !candidates.some(
        (c) =>
          c.route_group === group &&
          (fixedUpstreamId ||
            upstreamOrder.length ||
            allowCustomUpstreams ||
            c.base_url === officialBaseUrl) &&
          (!fixedUpstreamId || c.id === fixedUpstreamId) &&
          (!upstreamOrder.length || upstreamOrder.includes(c.id)),
      )
    )
      throw new HttpError(400, '所选路由未配置可用的上游 Key');
    const key = 'dsk_' + randomBytes(32).toString('base64url');
    ctx.db.run(
      'INSERT INTO openai_gateway_keys(id,user_id,name,prefix,key_hash,created_at,route_group,fixed_upstream_id,upstream_order,allow_custom_upstreams) VALUES(?,?,?,?,?,?,?,?,?,?)',
      randomUUID(),
      userId,
      name,
      key.slice(0, 12),
      digest(key),
      Date.now(),
      group,
      fixedUpstreamId ?? null,
      JSON.stringify(upstreamOrder),
      Number(allowCustomUpstreams),
    );
    res.status(201).json({ key });
  });
  router.delete(root + '/keys/:id', (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const owner = req.user!.id;
    ctx.db.transaction(() => {
      const result = ctx.db.run(
        'DELETE FROM openai_gateway_keys WHERE user_id=? AND id=?',
        owner,
        id,
      );
      if (!result.changes) throw new HttpError(404, '转发 Key 不存在');
      ctx.db.run('DELETE FROM openai_gateway_bindings WHERE user_id=? AND device_id=?', owner, id);
    });
    res.json({ ok: true });
  });
  return router;
}
