import { randomBytes, randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { digest } from '../../kernel/crypto';
import type { Database } from '../../kernel/database';
import { HttpError, requireUser } from '../../kernel/http';
import type { RelayKey } from './types';

// Bearer credentials confer only relay transfer rights. They never populate
// req.user, even if the owner is an administrator.
export function transferAccess(db: Database): RequestHandler {
  return (req, res, next) => {
    const authorization = req.get('authorization');
    res.set('Cache-Control', 'private, no-store');
    if (authorization === undefined) {
      if (!req.user) throw new HttpError(401, '请先登录');
      res.locals.relayOwner = req.user.id;
    } else {
      if (req.user) throw new HttpError(403, '请勿混用网页会话和中转密钥');
      const token = /^Bearer (drt_[\w-]{43})$/i.exec(authorization)?.[1];
      const key =
        token &&
        db.get<{ userId: string; id: string }>(
          'SELECT k.id,k.user_id AS userId FROM relay_cli_keys k JOIN users u ON u.id=k.user_id WHERE k.key_hash=? AND u.active=1',
          digest(token),
        );
      if (!key) throw new HttpError(401, '中转密钥无效或已撤销');
      res.locals.relayOwner = key.userId;
      db.run(
        'UPDATE relay_cli_keys SET last_used_at=? WHERE id=? AND user_id=?',
        new Date().toISOString(),
        key.id,
        key.userId,
      );
    }
    next();
  };
}

export const webOnly: RequestHandler = (req, res, next) => {
  if (req.get('authorization') !== undefined) throw new HttpError(403, '中转密钥仅可上传和下载');
  requireUser(req, res, next);
};

export function relayKeyRouter(db: Database) {
  const router = Router();
  router.get('/', (req, res) => {
    res.json(
      db.all<RelayKey>(
        'SELECT id,name,created_at AS createdAt,last_used_at AS lastUsedAt FROM relay_cli_keys WHERE user_id=? ORDER BY created_at DESC',
        req.user!.id,
      ),
    );
  });
  router.post('/', (req, res) => {
    const { name } = z.strictObject({ name: z.string().trim().min(1).max(80) }).parse(req.body);
    const id = randomUUID();
    const token = 'drt_' + randomBytes(32).toString('base64url');
    db.run(
      'INSERT INTO relay_cli_keys(id,user_id,name,key_hash,created_at) VALUES(?,?,?,?,?)',
      id,
      req.user!.id,
      name,
      digest(token),
      new Date().toISOString(),
    );
    res.status(201).json({ id, token });
  });
  router.delete('/:id', (req, res) => {
    const id = z.uuid().parse(req.params.id);
    if (!db.run('DELETE FROM relay_cli_keys WHERE id=? AND user_id=?', id, req.user!.id).changes)
      throw new HttpError(404, '密钥不存在');
    res.json({ ok: true });
  });
  return router;
}
