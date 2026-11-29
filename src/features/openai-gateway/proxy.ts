import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import { Router, type Request, type Response, type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import type { SecretVault } from '../../kernel/crypto';
import { HttpError } from '../../kernel/http';
import { readCredential, resolveGatewayDevice, type GatewayDevice } from './keys';
import {
  allowsModel,
  catalogKeys,
  isQuotaRejection,
  PoolUnavailable,
  reserveAttempt,
  recoverInterruptedAttempts,
  sessionDigest,
  settleAttempt,
  type PoolAttempt,
  type PoolKey,
} from './pool-routing';
import {
  readFailure,
  readJSON,
  relayResponse,
  sdkError,
  sendFailure,
  type RelayResult,
  type UpstreamFailure,
} from './proxy-response';

const prefix = '/openai/v1';
const generation = z.looseObject({
  model: z.string().min(1).max(200),
  stream: z.boolean().optional(),
  store: z.literal(false).nullish(),
  background: z.literal(false).nullish(),
  previous_response_id: z.null().optional(),
  conversation: z.null().optional(),
  prompt: z.null().optional(),
  tools: z.array(z.record(z.string(), z.unknown())).nullish(),
  stream_options: z.record(z.string(), z.unknown()).nullish(),
  max_output_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  max_tokens: z.number().int().positive().nullish(),
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// These tool declarations run on the client or perform public web searches. Resource-backed
// tools (e.g. file search and container execution) would share the upstream project namespace.
const safeTools = new Set([
  'function',
  'custom',
  'apply_patch',
  'local_shell',
  'web_search',
  'web_search_preview',
]);
function validateTools(tools: unknown) {
  if (!Array.isArray(tools)) throw new HttpError(400, 'Expected an array of tools.');
  for (const tool of tools) {
    if (!isObject(tool)) throw new HttpError(400, 'Invalid tool definition.');
    if (tool.type === 'namespace') validateTools(tool.tools);
    else if (tool.type === 'tool_search' && tool.execution === 'client') continue;
    else if (
      tool.type === 'shell' &&
      isObject(tool.environment) &&
      tool.environment.type === 'local'
    )
      continue;
    else if (!safeTools.has(String(tool.type)))
      throw new HttpError(400, 'This tool is unavailable through the gateway.');
  }
}

function validateContent(parts: unknown) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!isObject(part)) continue;
    if (part.file_id != null || (isObject(part.file) && part.file.file_id != null))
      throw new HttpError(400, 'Send inline content instead of an OpenAI project file ID.');
  }
}

const replayItems = new Set([
  'message',
  'additional_tools',
  'reasoning',
  'compaction',
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'apply_patch_call',
  'apply_patch_call_output',
  'local_shell_call',
  'local_shell_call_output',
  'shell_call',
  'shell_call_output',
  'tool_search_call',
  'tool_search_output',
  'web_search_call',
]);
function validateInput(input: unknown, responses: boolean) {
  if (responses && typeof input === 'string') return;
  if (!Array.isArray(input))
    throw new HttpError(400, responses ? 'Provide input.' : 'Provide messages.');
  for (const item of input) {
    if (!isObject(item)) throw new HttpError(400, 'Invalid input item.');
    const type = item.type ?? 'message';
    if (
      responses &&
      (!replayItems.has(String(type)) || (type === 'message' && item.content == null))
    )
      throw new HttpError(
        400,
        'Send full message and tool history instead of stored item references.',
      );
    if (
      responses &&
      (type === 'reasoning' || type === 'compaction') &&
      item.id &&
      !item.encrypted_content
    )
      throw new HttpError(
        400,
        'Replay reasoning or compaction items with their encrypted content.',
      );
    if (isObject(item.audio) && item.audio.id != null)
      throw new HttpError(400, 'Stored audio references are unavailable through the gateway.');
    if (type === 'tool_search_output' || type === 'additional_tools') validateTools(item.tools);
    validateContent(item.content);
    validateContent(item.output);
  }
}

function generationBody(payload: unknown, responses: boolean) {
  const parsed = generation.safeParse(payload);
  if (!parsed.success)
    throw new HttpError(400, 'Invalid generation request or unsupported server-side state.');
  const body = parsed.data;
  validateInput(responses ? body.input : body.messages, responses);
  if (body.tools) validateTools(body.tools);
  body.store = false;
  if (!responses && body.stream)
    body.stream_options = { ...body.stream_options, include_usage: true };
  return body;
}

function handleError(error: unknown, res: Response) {
  if (res.destroyed || res.writableEnded) return;
  const status = error instanceof HttpError ? error.status : 502;
  const message =
    error instanceof HttpError ? error.message : 'Could not complete the OpenAI request.';
  if (!res.headersSent && error instanceof PoolUnavailable && error.retryAt)
    res.set('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))));
  if (res.headersSent) {
    // No successful terminal event is emitted for a broken stream.
    const body = sdkError(status, message);
    res.end(
      'event: error\ndata: ' + JSON.stringify({ ...body.error, type: 'error', ...body }) + '\n\n',
    );
  } else res.status(status).json(sdkError(status, message));
}

export function createProxyRouter(
  ctx: Context,
  vault: SecretVault,
  options: { fetch?: typeof fetch; maxConcurrentRequests?: number } = {},
) {
  const router = Router();
  const active = new Map<AbortController, { userId: string; finished: Promise<void> }>();
  let stopping = false;
  const db = ctx.db;
  // Use a recently discovered catalog when choosing a credential for a listed model.
  const catalogs = new Map<
    string,
    {
      encryptedKey: string;
      organization: string;
      project: string;
      until: number;
      models: Set<string>;
    }
  >();
  const catalogAllows = (key: PoolKey, model: string) => {
    const report = catalogs.get(key.id);
    return (
      !report ||
      report.until <= Date.now() ||
      report.encryptedKey !== key.encrypted_key ||
      report.organization !== key.organization ||
      report.project !== key.project ||
      report.models.has(model)
    );
  };
  recoverInterruptedAttempts(db);
  const stop = async () => {
    stopping = true;
    const runs = [...active];
    for (const [controller] of runs) controller.abort(new HttpError(503, 'Gateway stopped.'));
    await Promise.allSettled(runs.map(([, run]) => run.finished));
  };
  ctx.effect(() => ctx.kernel.onShutdown(stop));
  ctx.on('dispose', stop);

  router.use(prefix, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (stopping) throw new HttpError(503, 'Gateway stopped.');
    res.locals.gateway = resolveGatewayDevice(ctx, req.get('authorization'));
    next();
  });
  const forwardEndpoint =
    (endpoint: 'models' | 'responses' | 'chat/completions') =>
    async (req: Request, res: Response) => {
      const device: GatewayDevice = res.locals.gateway;
      const { userId } = device;
      const responses = endpoint === 'responses';
      const body = endpoint === 'models' ? undefined : generationBody(req.body, responses);
      if (
        [...active.values()].filter((run) => run.userId === userId).length >=
        (options.maxConcurrentRequests ?? 5)
      )
        throw new HttpError(429, 'Too many concurrent gateway requests.');

      const controller = new AbortController();
      const timeout = AbortSignal.timeout(10 * 60_000);
      const signal = AbortSignal.any([controller.signal, timeout]);
      const disconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once('close', disconnect);
      const issue = (key: PoolKey) => {
        const apiKey = readCredential(vault, key.encrypted_key);
        if (!apiKey) throw new HttpError(503, 'The configured upstream credential is unreadable.');
        return (options.fetch ?? fetch)('https://api.openai.com/v1/' + endpoint, {
          method: body ? 'POST' : 'GET',
          headers: {
            Authorization: 'Bearer ' + apiKey,
            ...(key.organization && { 'OpenAI-Organization': key.organization }),
            ...(key.project && { 'OpenAI-Project': key.project }),
            ...(body && { 'Content-Type': 'application/json' }),
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal,
        });
      };
      const standardWebSearch =
        responses &&
        body?.tools?.some((t) => t.type === 'web_search') &&
        !body.tools.some((t) => t.type === 'web_search_preview');
      const freshResult = (): RelayResult => ({
        standardWebSearch,
        usage: null,
        cachedInputTokens: null,
        status: 'error',
      });
      const catalog = async () => {
        const keys = catalogKeys(db, device);
        if (!keys.length)
          throw new PoolUnavailable('No available upstream key in this device route group.');
        const models = new Map<string, unknown>();
        let listed = false;
        let failure: UpstreamFailure | undefined;
        let error: unknown;
        for (const key of keys) {
          signal.throwIfAborted();
          try {
            const response = await issue(key);
            if (!response.ok) {
              const rejection = await readFailure(response, freshResult());
              failure ??= rejection;
              continue;
            }
            const payload = await readJSON(response);
            if (!Array.isArray(payload.data))
              throw new HttpError(502, 'OpenAI returned an invalid model list.');
            listed = true;
            const available = payload.data.filter(
              (m: { id?: unknown }) => m && typeof m.id === 'string',
            );
            catalogs.set(key.id, {
              encryptedKey: key.encrypted_key,
              organization: key.organization,
              project: key.project,
              until: Date.now() + 5 * 60_000,
              models: new Set(available.map((m: { id: string }) => m.id)),
            });
            for (const model of available)
              if (
                model &&
                typeof model.id === 'string' &&
                allowsModel(key, model.id) &&
                !models.has(model.id)
              )
                models.set(model.id, model);
          } catch (e) {
            error = e;
          }
        }
        signal.throwIfAborted();
        if (listed) res.json({ object: 'list', data: [...models.values()] });
        else if (failure) sendFailure(res, failure);
        else throw error ?? new HttpError(502, 'Could not load the OpenAI model list.');
      };
      const forward = async () => {
        try {
          if (!body) return await catalog();
          const requestId = randomUUID();
          const sessionHash = sessionDigest(req, device, body);
          let previous: PoolAttempt | undefined;
          let previousFailure: UpstreamFailure | undefined;
          for (;;) {
            signal.throwIfAborted();
            let attempt: PoolAttempt;
            try {
              attempt = reserveAttempt(
                db,
                device,
                body,
                endpoint,
                requestId,
                sessionHash,
                previous,
                catalogAllows,
              );
            } catch (e) {
              if (e instanceof PoolUnavailable && previousFailure)
                return sendFailure(res, previousFailure);
              throw e;
            }
            const result = freshResult();
            const started = performance.now();
            const markAborted = () => {
              result.endedAt ??= performance.now();
            };
            signal.addEventListener('abort', markAborted, { once: true });
            let failure: UpstreamFailure | undefined;
            let errorCode: string | null = null;
            let status: number | null = null;
            try {
              const response = await issue(attempt.key);
              status = response.status;
              if (response.ok) {
                await relayResponse(response, res, result, signal, responses);
                if (result.status !== 'complete')
                  errorCode = result.providerError ?? 'upstream_incomplete';
                return;
              }
              failure = await readFailure(response, result);
              errorCode = failure.code ?? 'upstream_rejection';
              signal.throwIfAborted();
              if (previous || result.usage || !isQuotaRejection(failure))
                return sendFailure(res, failure);
            } catch (e) {
              if (controller.signal.aborted) result.status = 'cancelled';
              errorCode = timeout.aborted
                ? 'gateway_timeout'
                : controller.signal.aborted
                  ? 'gateway_cancelled'
                  : e instanceof HttpError && e.status === 503
                    ? 'unreadable_credential'
                    : (result.providerError ?? 'upstream_failure');
              throw e;
            } finally {
              signal.removeEventListener('abort', markAborted);
              settleAttempt(
                db,
                device,
                body,
                attempt,
                result,
                Math.round((result.endedAt ?? performance.now()) - started),
                status,
                errorCode,
                failure,
              );
            }
            previous = attempt;
            previousFailure = failure;
          }
        } catch (error) {
          handleError(
            timeout.aborted
              ? new HttpError(504, 'OpenAI request timed out.')
              : (controller.signal.reason ?? error),
            res,
          );
        } finally {
          res.off('close', disconnect);
          active.delete(controller);
        }
      };
      const finished = Promise.resolve().then(forward);
      active.set(controller, { userId, finished });
      await finished;
    };
  router.get(prefix + '/models', forwardEndpoint('models'));
  router.post(prefix + '/responses', forwardEndpoint('responses'));
  router.post(prefix + '/chat/completions', forwardEndpoint('chat/completions'));
  router.use(prefix, (_req, res) =>
    res.status(404).json(sdkError(404, 'Unknown gateway endpoint.')),
  );
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => handleError(error, res);
  router.use(prefix, errorHandler);
  return router;
}
