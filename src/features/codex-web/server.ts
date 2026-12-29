import { Router, type RequestHandler } from 'express';
import type { Context } from 'cordis';
import { z } from 'zod';
import { HttpError, requireAdmin } from '../../kernel/http';
import { DEFAULT_MAX_CONCURRENT_CHATS } from '../chat/limits';
import { productionLimits } from '../llm-production/types';
import type { CodexConfig } from './config';
import { CodexRpc, safeError, modelId, effortId } from './rpc';
import { CodexRun } from './run';
import { CodexStore } from './store';
import { codexReviewers, type CodexConnection, type CodexTurn } from './types';
import { manifest } from './manifest';
export { manifest };

const base = '/codex-web';
const projects = base + '/projects';
const project = projects + '/:projectId';
const threads = base + '/threads/:threadId';
const turns = base + '/turns/:turnId';
const id = z.uuid();
const name = z
  .string()
  .trim()
  .min(1, '请输入项目名称')
  .max(60)
  .regex(/^[^\x00-\x1f\x7f]+$/u, '项目名称包含无效字符');
const filePath = z.string().min(1).max(2048);
const submission = z.strictObject({
  requestId: id,
  prompt: z.string().trim().min(1).max(100_000),
  model: modelId.optional(),
  effort: effortId.optional(),
  approvalsReviewer: z.enum(codexReviewers).default('user'),
});

function owner(config?: CodexConfig): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (config && req.user!.id !== config.ownerId)
      return next(new HttpError(403, '仅限指定的管理员账号'));
    next();
  };
}

function responseFile(store: CodexStore, userId: string, turnId: string) {
  const turn = store.turn(userId, turnId);
  if (turn.status !== 'completed' || !turn.response.trim())
    throw new HttpError(409, '请先完成回复');
  const thread = store.thread(userId, turn.threadId);
  const project = store.project(userId, thread.projectId, true);
  return { project, turn, name: 'Codex-' + turn.id.slice(0, 8) + '.md' };
}

function relayRoutes(ctx: Context, store: CodexStore, config: CodexConfig) {
  const router = Router();
  router.post(project + '/import-relay', requireAdmin, owner(config), (req, res) => {
    const { cardId, attachmentId } = z
      .strictObject({ cardId: id, attachmentId: id.optional() })
      .parse(req.body);
    const projectId = id.parse(req.params.projectId);
    const userId = req.user!.id;
    store.project(userId, projectId, true);
    const file = ctx.relayTransfer.read(userId, cardId, attachmentId, productionLimits.fileBytes);
    res.status(201).json(store.files.import(projectId, file.name, file.data));
  });
  router.post(project + '/export-relay', requireAdmin, owner(config), async (req, res) => {
    const { path } = z.strictObject({ path: filePath }).parse(req.body);
    const userId = req.user!.id;
    const source = store.project(userId, id.parse(req.params.projectId));
    const file = store.files.read(source.id, path);
    const cardId = await ctx.relayTransfer.saveFile(userId, source.name, file.name, file.data);
    res.status(201).json({ cardId });
  });
  router.post(turns + '/relay', requireAdmin, owner(config), (req, res) => {
    const userId = req.user!.id;
    const { project, turn } = responseFile(store, userId, id.parse(req.params.turnId));
    res
      .status(201)
      .json({ cardId: ctx.relayTransfer.saveText(userId, project.name, turn.response) });
  });
  ctx.effect(() => ctx.http.register(router));
}

function events(ctx: Context, store: CodexStore, runs: Map<string, CodexRun>): RequestHandler {
  return (req, res) => {
    const userId = req.user!.id;
    const turn = store.turn(userId, id.parse(req.params.turnId));
    const run = runs.get(turn.id);
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let last: string | undefined;
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const end = () => {
      clearInterval(heartbeat);
      unsubscribe?.();
      if (!res.writableEnded) res.end();
    };
    function update() {
      if (res.writableEnded || res.destroyed || res.writableLength > 2 * 1024 * 1024) {
        end();
        return;
      }
      const current = run?.turn ?? turn;
      const append = last !== undefined && current.response.startsWith(last);
      const payload = {
        ...current,
        prompt: append ? undefined : current.prompt,
        response: append ? current.response.slice(last?.length) : current.response,
      };
      res.write(
        'event: ' +
          (append ? 'append' : 'snapshot') +
          '\ndata: ' +
          JSON.stringify(payload) +
          '\n\n',
      );
      last = current.response;
      if (current.status !== 'running') end();
    }
    if (run) {
      unsubscribe = run.subscribe(update);
      heartbeat = setInterval(() => {
        try {
          const user = ctx.auth.resolve(req.cookies.kh_session);
          if (user?.id !== userId || user.role !== 'admin') end();
          else res.write(': heartbeat\n\n');
        } catch {
          end();
        }
      }, 10_000);
      res.once('close', end);
    }
    update();
    if (!run) end();
  };
}

export function createCodexFeature(
  config?: CodexConfig,
  maxConcurrent = DEFAULT_MAX_CONCURRENT_CHATS,
) {
  return {
    name: manifest.id,
    inject: ['db', 'http', 'auth', 'kernel', 'production'],
    apply(ctx: Context) {
      const router = Router();
      router.use(base, requireAdmin, owner(config));
      ctx.effect(() => ctx.http.register(router));
      if (!config) {
        router.get(base + '/status', (_req, res) =>
          res.json({ configured: false, connected: false, models: [] }),
        );
        router.get(projects, (_req, res) => res.json([]));
        return;
      }
      const store = new CodexStore(ctx, config.projectRoot);
      const runs = new Map<string, CodexRun>();
      let probe: CodexRpc | undefined;
      let checking: Promise<CodexConnection> | undefined;
      let stopped = false;
      const dispose = () => {
        stopped = true;
        probe?.close();
        for (const run of runs.values())
          run.cancel('服务已停止，未自动重发。请核对远端状态。', true);
      };
      ctx.effect(() => ctx.kernel.onShutdown(async () => dispose()));
      ctx.effect(() => dispose);
      ctx.inject(['relayTransfer', 'http'], (active) => relayRoutes(active, store, config));
      router.get(base + '/status', async (_req, res) => {
        if (!checking) {
          probe = new CodexRpc(config);
          checking = (async () => {
            store.files.ready();
            return probe!.inspect();
          })()
            .catch((error) => ({
              configured: true,
              connected: false,
              models: [],
              error: safeError(error),
            }))
            .finally(() => {
              probe?.close();
              probe = undefined;
              checking = undefined;
            });
        }
        res.json(await checking);
      });
      router.get(projects, (req, res) => res.json(store.projects(req.user!.id)));
      router.post(projects, (req, res) => {
        const input = z.strictObject({ name }).parse(req.body);
        res.status(201).json(store.createProject(req.user!.id, input.name));
      });
      router.patch(project, (req, res) => {
        const patch = z
          .strictObject({ name: name.optional(), archived: z.boolean().optional() })
          .refine((p) => Object.keys(p).length > 0)
          .parse(req.body);
        store.changeProject(req.user!.id, id.parse(req.params.projectId), patch);
        res.json({ ok: true });
      });
      router.post(project + '/threads', (req, res) => {
        z.strictObject({}).parse(req.body);
        res
          .status(201)
          .json({ threadId: store.createThread(req.user!.id, id.parse(req.params.projectId)) });
      });
      router.get(threads, (req, res) => {
        const page = store.history(
          req.user!.id,
          id.parse(req.params.threadId),
          id.optional().parse(req.query.before),
        );
        res.json({ ...page, turns: page.turns.map((turn) => runs.get(turn.id)?.turn ?? turn) });
      });
      router.post(threads + '/turns', (req, res) => {
        if (stopped) throw new HttpError(503, 'Codex Web 正在停止');
        const { requestId, prompt, ...options } = submission.parse(req.body);
        const { turn, thread, replayed } = store.begin(
          req.user!.id,
          id.parse(req.params.threadId),
          requestId,
          prompt,
          options,
          maxConcurrent,
        );
        if (!replayed) {
          const run = new CodexRun(store, new CodexRpc(config), req.user!.id, turn, () =>
            runs.delete(turn.id),
          );
          runs.set(turn.id, run);
          void run.start(thread);
        }
        res.status(202).json({ turn: runs.get(turn.id)?.turn ?? turn, replayed });
      });
      router.get(turns + '/events', events(ctx, store, runs));
      router.post(turns + '/stop', (req, res) => {
        const turn = store.turn(req.user!.id, id.parse(req.params.turnId));
        runs.get(turn.id)?.cancel();
        res.json({ ok: true });
      });
      router.post(turns + '/approval', (req, res) => {
        const input = z.strictObject({ approvalId: id, accept: z.boolean() }).parse(req.body);
        const turn = store.turn(req.user!.id, id.parse(req.params.turnId));
        const run = runs.get(turn.id);
        if (!run) throw new HttpError(409, '任务已结束');
        run.decide(input.approvalId, input.accept);
        res.json({ ok: true });
      });
      router.get(project + '/files', (req, res) => {
        const source = store.project(req.user!.id, id.parse(req.params.projectId));
        const path = z.string().max(2048).default('').parse(req.query.path);
        res.json(store.files.list(source.id, path));
      });
      router.get(project + '/download', (req, res) => {
        const source = store.project(req.user!.id, id.parse(req.params.projectId));
        const file = store.files.read(source.id, filePath.parse(req.query.path));
        res.attachment(file.name).type('application/octet-stream').send(file.data);
      });
      router.post(project + '/import-artifact', (req, res) => {
        const { artifactId } = z.strictObject({ artifactId: id }).parse(req.body);
        const source = store.project(req.user!.id, id.parse(req.params.projectId), true);
        const { artifact, data } = ctx.production.download(req.user!.id, artifactId);
        res.status(201).json(store.files.import(source.id, artifact.name, data));
      });
      router.post(project + '/publish', (req, res) => {
        const { path } = z.strictObject({ path: filePath }).parse(req.body);
        const source = store.project(req.user!.id, id.parse(req.params.projectId), true);
        const file = store.files.read(source.id, path);
        res.status(201).json(ctx.production.saveProjectFile(req.user!, source.id, file));
      });
      router.post(turns + '/publish', (req, res) => {
        const { project, turn, name } = responseFile(
          store,
          req.user!.id,
          id.parse(req.params.turnId),
        );
        res.status(201).json(
          ctx.production.saveProjectFile(req.user!, project.id, {
            name,
            data: Buffer.from(turn.response),
            mimeType: 'text/markdown',
            idempotencyKey: 'codex-response:' + turn.id,
          }),
        );
      });
    },
  };
}
