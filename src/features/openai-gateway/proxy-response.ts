import { once } from 'node:events';
import type { Response as ExpressResponse } from 'express';
import { embeddingUsage } from '../../adapters/embeddings';
import { HttpError } from '../../kernel/http';
import type { EmbeddingUsage } from '../../shared/types';

const maxPayload = 32 * 1024 * 1024;
export interface RelayResult {
  usage: EmbeddingUsage | null;
  cachedInputTokens: number | null;
  providerError?: string;
  initialRejection?: boolean;
  canRetry?: (failure: UpstreamFailure) => boolean;
  onProgress?: () => void;
  endedAt?: number;
  terminal?: boolean;
  searchCallIds?: Set<string>;
  standardWebSearch?: boolean;
  rememberOutput?: (items: unknown[]) => boolean;
  onAcceptedOutput?: () => void;
  details?: {
    writes30m?: number;
    writes12h?: number;
    writeTotal?: number;
    model?: string;
    tier?: string;
    extraCharges?: boolean;
    richInput?: boolean;
    richOutput?: boolean;
    webSearchCalls?: number;
  };
  status: 'complete' | 'error' | 'cancelled';
}

const upstreamCodes = new Set([
  'insufficient_quota',
  'rate_limit_exceeded',
  'model_not_found',
  'invalid_api_key',
  'context_length_exceeded',
  'server_error',
  'unsupported_value',
  'unsupported_parameter',
  'invalid_request_error',
  'content_policy_violation',
  'billing_hard_limit_reached',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
]);
export function sdkError(status: number, message: string, providerCode?: unknown) {
  const type =
    status === 401
      ? 'authentication_error'
      : status === 403
        ? 'permission_error'
        : status === 429
          ? 'rate_limit_error'
          : status >= 500
            ? 'api_error'
            : 'invalid_request_error';
  const code =
    typeof providerCode === 'string' && upstreamCodes.has(providerCode) ? providerCode : null;
  return { error: { message, type, param: null, code } };
}

function emptyOutput(value: Record<string, any>) {
  return (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.usage == null &&
    value.choices == null &&
    value.item == null &&
    value.delta == null &&
    value.content == null &&
    value.output_text == null &&
    value.function_call == null &&
    value.tool_calls == null &&
    (value.output == null || (Array.isArray(value.output) && !value.output.length))
  );
}

function emptyStart(payload: Record<string, any>) {
  const response = payload.response;
  return (
    (payload.type === 'response.created' || payload.type === 'response.in_progress') &&
    response &&
    !response.error &&
    (response.status == null ||
      response.status === 'in_progress' ||
      response.status === 'queued') &&
    emptyOutput(payload) &&
    emptyOutput(response)
  );
}

function failedResponse(payload: Record<string, any>) {
  return (
    payload.error ||
    payload.response?.error ||
    payload.response?.status === 'failed' ||
    payload.type === 'error' ||
    payload.type === 'response.failed' ||
    payload.status === 'failed'
  );
}

function observe(payload: Record<string, any>, result: RelayResult, beforeOutput = false) {
  if (failedResponse(payload)) {
    const error = payload.error ?? payload.response?.error;
    const code = error?.code ?? payload.code ?? error?.type;
    if (upstreamCodes.has(code)) result.providerError = code;
    // A response id can also be allocated for a refusal. Require an explicit empty
    // output list if the server has already created a response.
    const response = payload.response ?? payload;
    result.initialRejection =
      beforeOutput &&
      !result.usage &&
      (payload.type == null || payload.type === 'response.failed' || payload.type === 'error') &&
      (response.status == null || response.status === 'failed') &&
      emptyOutput(payload) &&
      emptyOutput(response) &&
      ((!response.created_at && !response.id) || Array.isArray(response.output));
  }
  const reported = payload.response?.usage ?? payload.usage;
  const cached =
    reported?.input_tokens_details?.cached_tokens ?? reported?.prompt_tokens_details?.cached_tokens;
  if (Number.isSafeInteger(cached) && cached >= 0) result.cachedInputTokens = cached;
  const details = (result.details ??= {});
  const envelope = payload.response ?? payload;
  if (typeof envelope.model === 'string') details.model = envelope.model;
  if (typeof envelope.service_tier === 'string') details.tier = envelope.service_tier;
  const inputDetails = reported?.input_tokens_details ?? reported?.prompt_tokens_details;
  const outputDetails = reported?.output_tokens_details ?? reported?.completion_tokens_details;
  const writeCounts = inputDetails?.cache_write_tokens_details;
  const capture = (field: 'writes30m' | 'writes12h' | 'writeTotal', value: unknown) => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      details[field] = value;
  };
  capture('writes30m', writeCounts?.ttl_30m_tokens);
  capture('writes12h', writeCounts?.ttl_12h_tokens);
  capture('writeTotal', inputDetails?.cache_write_tokens);
  if (inputDetails?.image_tokens > 0 || inputDetails?.audio_tokens > 0) details.richInput = true;
  if (outputDetails?.image_tokens > 0 || outputDetails?.audio_tokens > 0) details.richOutput = true;
  const observeItem = (item?: { type?: string; id?: string; status?: string }) => {
    if (item?.type === 'image_generation_call') details.extraCharges = true;
    if (item?.type !== 'web_search_call') return;
    if (!result.standardWebSearch || typeof item.id !== 'string' || !item.id) {
      details.extraCharges = true;
      return;
    }
    // Only completed calls are priced; the same id can occur in several SSE events and the final JSON.
    if (item.status === 'completed') {
      (result.searchCallIds ??= new Set()).add(item.id);
      details.webSearchCalls = result.searchCallIds.size;
    } else if (item.status === 'failed' || item.status === 'incomplete')
      details.extraCharges = true;
  };
  observeItem(payload.item);
  if (Array.isArray(envelope.output)) envelope.output.forEach(observeItem);
  const usage = embeddingUsage(reported);
  if (usage) {
    result.usage = {
      input: usage.input ?? result.usage?.input ?? null,
      output: usage.output ?? result.usage?.output ?? null,
      total: usage.total ?? result.usage?.total ?? null,
    };
  }
}

export async function readJSON(response: Response, onProgress?: () => void) {
  if (!response.body) throw new HttpError(502, 'The upstream returned an empty response.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength) onProgress?.();
      length += value.length;
      if (length > maxPayload)
        throw new HttpError(502, 'The upstream response exceeded the size limit.');
      text += decoder.decode(value, { stream: true });
    }
    const payload = JSON.parse(text + decoder.decode());
    if (!payload || Array.isArray(payload) || typeof payload !== 'object')
      throw new HttpError(502, 'The upstream returned invalid JSON.');
    return payload as Record<string, any>;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function acceptedOutput(result: RelayResult) {
  result.onAcceptedOutput?.();
  result.onAcceptedOutput = undefined;
}

function observeResponseOutput(output: unknown, completed: boolean, result: RelayResult) {
  const items = Array.isArray(output) ? output : [];
  if (items.length) result.rememberOutput?.(items);
  if (completed || items.some((item) => typeof item?.type === 'string')) acceptedOutput(result);
}

function upstreamRequestId(response: Response) {
  const id = response.headers.get('x-request-id');
  return id && /^[\w.-]{1,200}$/.test(id) ? id : null;
}

function relayHeaders(response: Response, res: ExpressResponse) {
  const requestId = upstreamRequestId(response);
  if (requestId) res.set('x-request-id', requestId);
  res.status(response.status);
}

function quotaRefusal(response: Response, result: RelayResult, streamError?: string) {
  if (!result.canRetry || !result.initialRejection || result.usage) return;
  const failure: UpstreamFailure = {
    status: response.status,
    code: result.providerError ?? null,
    beforeGeneration: true,
    requestId: upstreamRequestId(response),
    retrySeconds: null,
    streamError,
  };
  if (result.canRetry(failure)) return failure;
}

// Preserve complete event frames, including tool argument deltas and encrypted reasoning.
// Only error frames are replaced, as providers can include fragments of credentials in errors.
async function streamResponse(
  response: Response,
  res: ExpressResponse,
  result: RelayResult,
  signal: AbortSignal,
  responses: boolean,
) {
  if (!response.body) throw new HttpError(502, 'The upstream returned an empty stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal = false;
  let failed = false;
  // Delay only empty setup events. Do not commit the first upstream's response id,
  // headers or sequence numbers if an immediate refusal can use a different key.
  let pending: string | null = '';
  const commit = () => {
    if (pending === null || signal.aborted || res.destroyed) return;
    relayHeaders(response, res);
    res.type('text/event-stream').set('X-Accel-Buffering', 'no').flushHeaders();
    if (pending) res.write(pending);
    pending = null;
  };
  // Bound both latency on slow providers and memory used by repeated metadata.
  const openTimer = setTimeout(commit, 5000).unref();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (value?.byteLength) result.onProgress?.();
      const searchFrom = Math.max(0, buffer.length - 3);
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // Large terminal events can span many network chunks. Search only the new bytes
      // and the possible split delimiter until there is a complete frame to parse.
      if (!done && !/\r?\n\r?\n/.test(buffer.slice(searchFrom))) {
        if (buffer.length > maxPayload)
          throw new HttpError(502, 'An upstream stream event exceeded the size limit.');
        continue;
      }
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop()!;
      if (done && buffer.trim()) {
        frames.push(buffer);
        buffer = '';
      }
      if (buffer.length > maxPayload)
        throw new HttpError(502, 'An upstream stream event exceeded the size limit.');
      for (let frame of frames) {
        if (frame.length > maxPayload)
          throw new HttpError(502, 'An upstream stream event exceeded the size limit.');
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        let setup = !data && frame.split(/\r?\n/).every((line) => !line || line.startsWith(':'));
        if (data.trim() === '[DONE]') {
          terminal = !responses;
          if (terminal) acceptedOutput(result);
        } else if (data) {
          const payload = JSON.parse(data);
          observe(payload, result, pending !== null);
          if (responses && payload.type === 'response.completed') terminal = true;
          if (responses && payload.type === 'response.incomplete') {
            terminal = true;
            failed = true;
          }
          if (failedResponse(payload)) {
            failed = terminal = true;
            const error = sdkError(
              502,
              'The upstream could not complete the request.',
              result.providerError,
            );
            frame = payload.type
              ? 'event: error\ndata: ' + JSON.stringify({ ...error.error, type: 'error' })
              : 'data: ' + JSON.stringify(error);
            const refusal = quotaRefusal(response, result, frame);
            if (refusal) return refusal;
          } else if (responses) {
            setup = emptyStart(payload);
            // An added item can precede cancellation. Record its exact opaque value if present.
            if (
              (payload.type === 'response.output_item.added' ||
                payload.type === 'response.output_item.done') &&
              typeof payload.item?.type === 'string'
            ) {
              const hasCiphertext = result.rememberOutput?.([payload.item]);
              if (hasCiphertext || payload.type === 'response.output_item.done')
                acceptedOutput(result);
            } else if (
              payload.response &&
              (payload.type === 'response.completed' || payload.type === 'response.incomplete')
            )
              observeResponseOutput(
                payload.response.output,
                payload.type === 'response.completed',
                result,
              );
          }
        }
        if (pending !== null && setup && pending.length + frame.length < 512 * 1024) {
          pending += frame + '\n\n';
          continue;
        }
        commit();
        const canWrite = res.write(frame + '\n\n');
        if (terminal) {
          // SDKs close after the final event. Account for it immediately instead of
          // waiting for OpenAI to close its HTTP body or the downstream socket to drain.
          result.terminal = true;
          result.status = failed ? 'error' : 'complete';
          res.end();
          return;
        }
        if (!canWrite) await once(res, 'drain', { signal });
      }
      if (done) break;
    }
    throw new HttpError(502, 'The upstream closed the stream before the final event.');
  } finally {
    clearTimeout(openTimer);
    // The terminal event or stream failure precedes releasing the upstream reader.
    result.endedAt ??= performance.now();
    // Reader cleanup can stall after a terminal frame. The ledger must not depend on it.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export interface UpstreamFailure {
  status: number;
  code: string | null;
  retrySeconds: number | null;
  requestId: string | null;
  beforeGeneration: boolean;
  streamError?: string;
}

export async function readFailure(
  response: Response,
  result: RelayResult,
): Promise<UpstreamFailure> {
  let code: string | null = null;
  let beforeGeneration = false;
  if (
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
  ) {
    try {
      const payload = await readJSON(response, result.onProgress);
      observe(payload, result);
      beforeGeneration =
        !!payload.error &&
        !payload.response &&
        !payload.id &&
        !payload.created_at &&
        emptyOutput(payload);
      const value = payload.error?.code ?? payload.error?.type;
      if (upstreamCodes.has(value)) code = value;
    } catch {
      /* Retain the upstream HTTP status without reflecting its body. */
    }
  } else await response.body?.cancel().catch(() => {});
  const retry = response.headers.get('retry-after');
  let seconds = retry && /^\d{1,9}$/.test(retry) ? Number(retry) : null;
  if (seconds === null && retry && /^[A-Za-z]{3}, /.test(retry)) {
    const until = Date.parse(retry);
    if (Number.isFinite(until)) seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  }
  return {
    status: response.status >= 400 ? response.status : 502,
    code,
    retrySeconds: seconds,
    beforeGeneration,
    requestId: upstreamRequestId(response),
  };
}

export function sendFailure(res: ExpressResponse, failure: UpstreamFailure) {
  if (failure.retrySeconds !== null) res.set('Retry-After', String(failure.retrySeconds));
  if (failure.requestId) res.set('x-request-id', failure.requestId);
  if (failure.streamError) {
    res.status(200).type('text/event-stream').set('X-Accel-Buffering', 'no');
    res.end(failure.streamError + '\n\n');
    return;
  }
  const status = failure.status === 200 ? 429 : failure.status;
  res
    .status(status)
    .json(
      sdkError(
        status,
        failure.status === 200
          ? 'The upstream rejected the request because the available quota was exhausted.'
          : `The upstream rejected the request (HTTP ${status}).`,
        failure.code,
      ),
    );
}

export async function relayResponse(
  response: Response,
  res: ExpressResponse,
  result: RelayResult,
  signal: AbortSignal,
  responses: boolean,
) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType === 'text/event-stream')
    return streamResponse(response, res, result, signal, responses);
  if (contentType !== 'application/json') {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(502, 'The upstream returned an unsupported response type.');
  }
  const payload = await readJSON(response, result.onProgress);
  signal.throwIfAborted();
  observe(payload, result, true);
  if (failedResponse(payload)) {
    const refusal = quotaRefusal(response, result);
    if (refusal) return refusal;
    throw new HttpError(502, 'The upstream could not complete the request.');
  }
  relayHeaders(response, res);
  if (responses) observeResponseOutput(payload.output, payload.status === 'completed', result);
  else if (Array.isArray(payload.choices) && payload.choices.length) acceptedOutput(result);
  result.terminal = true;
  result.status = payload.status === 'incomplete' ? 'error' : 'complete';
  res.json(payload);
}
