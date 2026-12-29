import WebSocket from 'ws';
import { z } from 'zod';
import { APP_VERSION } from '../../shared/version';
import { HttpError } from '../../kernel/http';
import type { CodexConfig } from './config';
import { codexEfforts, type CodexConnection, type CodexModel } from './types';

const message = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().optional() }).nullable().optional(),
});

export type RpcEvent = z.infer<typeof message>;
export const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
export const remoteId = z.string().min(1).max(256);
export const effortId = z.enum(codexEfforts);
export const disconnected = 'Codex 连接已断开，请检查 Monitor。未自动重发，远端任务可能仍在执行。';

export function safeError(error: unknown) {
  return error instanceof HttpError ? error.message : 'Codex 网关响应异常，请核对版本、权限与连接';
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

// One authenticated connection per operation. Neither RPC payloads nor credentials
// pass through the HTTP API. Requests with an unknown outcome are never replayed.
export class CodexRpc {
  private socket?: WebSocket;
  private sequence = 0;
  private pending = new Map<string, Pending>();
  private closed?: Error;
  private opening?: (reason: Error) => void;
  onEvent?: (event: RpcEvent) => void;
  onFailure?: (error: Error) => void;

  constructor(private config: CodexConfig) {}

  async connect() {
    if (this.closed) throw this.closed;
    const socket = (this.socket = new WebSocket(this.config.url, {
      headers: { Authorization: 'Bearer ' + this.config.token },
      handshakeTimeout: 10_000,
      maxPayload: 2 * 1024 * 1024,
      followRedirects: false,
      perMessageDeflate: false,
    }));
    socket.on('error', () => this.close(new HttpError(503, disconnected)));
    socket.on('close', () => this.close(new HttpError(503, disconnected)));
    socket.on('unexpected-response', (_request, res) => {
      res.destroy();
      this.close(
        new HttpError(
          503,
          res.statusCode === 429
            ? '网关连接名额已满，请稍后再试'
            : res.statusCode === 401 || res.statusCode === 403
              ? 'Monitor 拒绝连接，请核对服务密钥和启用状态'
              : 'Codex 网关暂时无法连接',
        ),
      );
    });
    socket.on('message', (data, binary) => {
      if (this.closed) return;
      try {
        if (binary) throw new Error();
        const event = message.parse(JSON.parse(data.toString()));
        if (event.method) {
          if (this.onEvent) this.onEvent(event);
          else if (event.id !== undefined) this.deny(event.id);
          return;
        }
        if (typeof event.id !== 'string') return;
        const pending = this.pending.get(event.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(event.id);
        if (event.error) {
          pending.reject(
            new HttpError(
              502,
              event.error.code === -32003
                ? 'Monitor 未授权此会话或模型'
                : event.error.code === -32001
                  ? 'Codex 服务繁忙，请稍后再试'
                  : 'Codex 未接受请求，请检查服务授权、模型和项目目录',
            ),
          );
        } else pending.resolve(event.result);
      } catch (error) {
        this.close(new HttpError(502, safeError(error)));
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.opening = reject;
      socket.once('open', () => {
        this.opening = undefined;
        resolve();
      });
    });
    await this.request('initialize', {
      clientInfo: { name: 'drift_space', title: 'Drift Space', version: APP_VERSION },
    });
    this.send({ method: 'initialized', params: {} });
  }

  private send(data: unknown) {
    if (this.closed || this.socket?.readyState !== WebSocket.OPEN)
      throw this.closed ?? new HttpError(503, disconnected);
    this.socket.send(JSON.stringify(data));
  }

  request(method: string, params: object, timeout = 20_000) {
    const id = 'drift-' + ++this.sequence;
    return new Promise<unknown>((resolve, reject) => {
      this.send({ id, method, params });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, 'Codex 响应超时，未自动重发。请核对远端任务状态。'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  decide(id: string | number, accept: boolean) {
    this.send({ id, result: { decision: accept ? 'accept' : 'decline' } });
  }

  deny(id: string | number) {
    this.send({ id, error: { code: -32601, message: 'Unsupported request' } });
  }

  async account() {
    const { account } = z
      .object({
        account: z
          .object({
            type: z.string(),
            planType: z
              .string()
              .regex(/^[a-z0-9_]{1,64}$/i)
              .nullish(),
          })
          .nullable(),
      })
      .parse(await this.request('account/read', { refreshToken: false }));
    if (account?.type !== 'chatgpt')
      throw new HttpError(
        409,
        '请在 Monitor 的「Codex 接入管理」使用 ChatGPT 账号登录。不会切换到 API Key。',
      );
    return account.planType ?? undefined;
  }

  async inspect(): Promise<CodexConnection> {
    await this.connect();
    const plan = await this.account();
    return { configured: true, connected: true, plan, models: await this.models() };
  }

  async models(): Promise<CodexModel[]> {
    const models = new Map<string, CodexModel>();
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = z
        .object({
          data: z.array(
            z.object({
              model: modelId,
              displayName: z.string().optional(),
              hidden: z.boolean().optional(),
              isDefault: z.boolean().optional(),
              defaultReasoningEffort: z.string().nullish(),
              supportedReasoningEfforts: z
                .array(z.object({ reasoningEffort: z.string() }))
                .nullish(),
            }),
          ),
          nextCursor: z.string().nullish(),
        })
        .parse(await this.request('model/list', { limit: 100, includeHidden: false, cursor }));
      for (const entry of page.data) {
        if (entry.hidden) continue;
        const efforts = codexEfforts.filter((value) =>
          entry.supportedReasoningEfforts?.some((option) => option.reasoningEffort === value),
        );
        models.set(entry.model, {
          id: entry.model,
          name: (entry.displayName || entry.model).slice(0, 120),
          isDefault: entry.isDefault === true,
          efforts,
          defaultEffort: efforts.find((value) => value === entry.defaultReasoningEffort) ?? null,
        });
      }
      if (!page.nextCursor || page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    }
    return [...models.values()];
  }

  close(error?: Error) {
    if (this.closed) return;
    this.closed = error ?? new HttpError(503, 'Codex 连接已关闭');
    this.opening?.(this.closed);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(this.closed);
    }
    this.pending.clear();
    if (error) this.socket?.terminate();
    else this.socket?.close();
    if (error) this.onFailure?.(error);
  }
}
