import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import { Router, type Request, type Response, type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import {
  lacksCatalog,
  responsesLiteHeader,
  type UpstreamClient,
  type UpstreamEndpoint,
} from './upstream';
import type { SecretVault } from '../../kernel/crypto';
import { HttpError } from '../../kernel/http';
import { readCredential, resolveGatewayDevice, type GatewayDevice } from './keys';
import {
  allowsModel,
  catalogKeys,
  catalogSnapshot,
  isQuotaRejection,
  markFailure,
  PoolUnavailable,
  reserveAttempt,
  recoverInterruptedAttempts,
  sessionRoute,
  settleAttempt,
  type PoolAttempt,
  type PoolKey,
} from './pool-routing';
import { createHistoryRecorder } from './history-origin';
import { recordActivity, recordRefusal } from './device-activity';
import { GatewayInputError, validateInput, validateTools } from './request-validation';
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

function generationBody(payload: unknown, responses: boolean) {
  const parsed = generation.safeParse(payload);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === 'previous_response_id' || field === 'conversation' || field === 'prompt')
      throw new GatewayInputError(
        'stored_reference_not_supported',
        field,
        'Send the input inline. This gateway does not resolve stored upstream resources.',
      );
    const param =
      typeof field === 'string' && Object.hasOwn(generation.shape, field) ? field : 'body';
    throw new GatewayInputError(
      'invalid_request',
      param,
      field === 'background' || field === 'store'
        ? 'This gateway requires stateless, foreground requests.'
        : 'Invalid generation request.',
    );
  }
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
    error instanceof HttpError ? error.message : 'Could not complete the upstream request.';
  const { error: sdkDetail } = sdkError(status, message);
  const detail =
    error instanceof GatewayInputError
      ? { ...sdkDetail, code: error.code, param: error.param }
      : sdkDetail;
  if (!res.headersSent && error instanceof PoolUnavailable && error.retryAt)
    res.set('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))));
  if (res.headersSent) {
    // No successful terminal event is emitted for a broken stream.
    res.end(
      'event: error\ndata: ' + JSON.stringify({ ...detail, type: 'error', error: detail }) + '\n\n',
    );
  } else res.status(status).json({ error: detail });
}

// Long Codex responses can continue well beyond ten minutes. Progress only
// renews the idle limit. There is still an independent, finite upper bound.
export function gatewayDeadline(idleMs = 10 * 60_000, totalMs = 60 * 60_000) {
  const controller = new AbortController();
  const expire = () => controller.abort(new HttpError(504, 'Upstream request timed out.'));
  let stopped = false;
  const idle = setTimeout(expire, idleMs).unref();
  const total = setTimeout(expire, totalMs).unref();
  return {
    signal: controller.signal,
    progress: () => {
      if (!stopped && !controller.signal.aborted) idle.refresh();
    },
    stop: () => {
      stopped = true;
      clearTimeout(idle);
      clearTimeout(total);
    },
  };
}

export function createProxyRouter(
  ctx: Context,
  vault: SecretVault,
  options: { upstream: UpstreamClient; maxConcurrentRequests?: number },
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
      baseUrl: string;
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
      report.baseUrl !== key.base_url ||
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
  router.get(prefix + '/drift/status', (_req, res) => {
    const device: GatewayDevice = res.locals.gateway;
    let status = 'ready';
    try {
      const keys = catalogKeys(db, device);
      if (!keys.length) status = 'budget';
      else if (!keys.some((key) => !!readCredential(vault, key.encrypted_key)))
        status = 'unreadable_credential';
    } catch (error) {
      if (!(error instanceof PoolUnavailable)) throw error;
      status = error.reason;
    }
    recordActivity(db, device, 'check', 200, status);
    res.json({
      deviceRef: device.deviceId.slice(0, 8),
      upstreamRef: device.fixedUpstreamId?.slice(0, 8) ?? null,
      ...(device.upstreamOrder.length > 0 && { routeMode: 'ordered' }),
      status,
    });
  });
  const forwardEndpoint = (endpoint: UpstreamEndpoint) => async (req: Request, res: Response) => {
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
    const deadline = gatewayDeadline();
    const signal = AbortSignal.any([controller.signal, deadline.signal]);
    const disconnect = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', disconnect);
    const issue = (key: PoolKey) => {
      const apiKey = readCredential(vault, key.encrypted_key);
      if (!apiKey) throw new HttpError(503, 'The configured upstream credential is unreadable.');
      return options.upstream.request(
        key,
        apiKey,
        endpoint,
        signal,
        body,
        responses && req.get(responsesLiteHeader) === 'true',
      );
    };
    const standardWebSearch =
      responses &&
      body?.tools?.some((t) => t.type === 'web_search') &&
      !body.tools.some((t) => t.type === 'web_search_preview');
    const freshResult = (): RelayResult => ({
      standardWebSearch,
      onProgress: deadline.progress,
      usage: null,
      cachedInputTokens: null,
      status: 'error',
    });
    const catalog = async () => {
      const currentKeys = catalogSnapshot(db, device);
      const keys = currentKeys();
      if (!keys.size)
        throw new PoolUnavailable(
          'No available upstream key in this device route group.',
          undefined,
          'budget',
        );
      const listings = new Map<PoolKey, { id: string }[]>();
      let failure: UpstreamFailure | undefined;
      let error: unknown;
      for (const id of keys.keys()) {
        signal.throwIfAborted();
        const key = currentKeys().get(id);
        if (!key) continue;
        try {
          const response = await issue(key);
          if (!response.ok) {
            const rejection = await readFailure(response, freshResult());
            // Some compatible services support generation without a model list.
            // Only use an explicit administrator list for an absent endpoint.
            if (lacksCatalog(key.base_url, rejection.status) && !rejection.code) {
              const configured: string[] = JSON.parse(key.models_json);
              if (configured.length) {
                catalogs.delete(key.id);
                listings.set(
                  key,
                  configured.map((id) => ({ id, object: 'model' })),
                );
                continue;
              }
            }
            if (isQuotaRejection(rejection))
              db.transaction(() => markFailure(db, device, key, rejection));
            failure ??= rejection;
            continue;
          }
          const payload = await readJSON(response, deadline.progress);
          if (!Array.isArray(payload.data))
            throw new HttpError(502, 'The upstream returned an invalid model list.');
          const available: { id: string }[] = payload.data.filter(
            (m: { id?: unknown }) => m && typeof m.id === 'string',
          );
          listings.set(key, available);
          catalogs.set(key.id, {
            encryptedKey: key.encrypted_key,
            baseUrl: key.base_url,
            organization: key.organization,
            project: key.project,
            until: Date.now() + 5 * 60_000,
            models: new Set(available.map((m) => m.id)),
          });
        } catch (e) {
          error = e;
        }
      }
      signal.throwIfAborted();
      const eligible = currentKeys();
      let listed = false;
      const models = new Map<string, unknown>();
      for (const [source, available] of listings) {
        const key = eligible.get(source.id);
        if (
          !key ||
          key.encrypted_key !== source.encrypted_key ||
          key.base_url !== source.base_url ||
          key.organization !== source.organization ||
          key.project !== source.project
        )
          continue;
        listed = true;
        for (const model of available)
          if (allowsModel(key, model.id) && !models.has(model.id)) models.set(model.id, model);
      }
      if (listed) {
        recordActivity(db, device, 'models', 200);
        res.json({ object: 'list', data: [...models.values()] });
      } else if (failure) {
        recordActivity(
          db,
          device,
          'blocked',
          failure.status,
          failure.code ?? 'catalog_unavailable',
        );
        sendFailure(res, failure);
      } else if (!eligible.size || listings.size)
        throw new PoolUnavailable('No listed upstream key is still available.');
      else throw error ?? new HttpError(502, 'Could not load the upstream model list.');
    };
    const forward = async () => {
      let dispatched = false;
      try {
        if (!body) return await catalog();
        const requestId = randomUUID();
        res.set('X-Drift-Request-Id', requestId);
        const route = sessionRoute(req, device, body);
        const previous: PoolAttempt[] = [];
        let previousFailure: UpstreamFailure | undefined;
        for (;;) {
          signal.throwIfAborted();
          if (res.destroyed || res.writableEnded) return;
          let attempt: PoolAttempt;
          try {
            attempt = reserveAttempt(
              db,
              device,
              body,
              endpoint,
              requestId,
              route,
              previous,
              catalogAllows,
            );
          } catch (e) {
            if (e instanceof PoolUnavailable && previousFailure)
              return sendFailure(res, previousFailure);
            throw e;
          }
          dispatched = true;
          const result = freshResult();
          result.onAcceptedOutput = attempt.confirmBinding;
          result.canRetry = isQuotaRejection;
          if (responses)
            result.rememberOutput = createHistoryRecorder(db, device, route.bearer, attempt.key);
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
            deadline.progress();
            status = response.status;
            failure = response.ok
              ? await relayResponse(response, res, result, signal, responses)
              : await readFailure(response, result);
            if (!failure) {
              if (result.status !== 'complete')
                errorCode = result.providerError ?? 'upstream_incomplete';
              return;
            }
            errorCode = failure.code ?? 'upstream_rejection';
            signal.throwIfAborted();
            if (result.usage || !isQuotaRejection(failure)) return sendFailure(res, failure);
          } catch (e) {
            if (controller.signal.aborted) result.status = 'cancelled';
            errorCode = deadline.signal.aborted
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
          previous.push(attempt);
          previousFailure = failure;
        }
      } catch (error) {
        const cause = signal.reason ?? error;
        if (!dispatched) recordRefusal(db, device, cause);
        handleError(cause, res);
      } finally {
        deadline.stop();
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
  router.use(prefix, (_req, res) => {
    recordActivity(db, res.locals.gateway, 'blocked', 404, 'unsupported_endpoint');
    res.status(404).json(sdkError(404, 'Unknown gateway endpoint.'));
  });
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.locals.gateway) recordRefusal(db, res.locals.gateway, error);
    handleError(error, res);
  };
  router.use(prefix, errorHandler);
  return router;
}
