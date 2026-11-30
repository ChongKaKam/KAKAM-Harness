import { HttpError } from '../kernel/http';
import type { ReasoningEffort } from '../shared/types';
import { captureErrorBody, providerFetch } from './diagnostics';
import { generationRequest } from './generation-request';
import type {
  ModelAdapter,
  ProviderConnection,
  ProviderEvent,
  ProviderMessage,
  ToolCall,
  ToolDefinition,
  ToolEvent,
  ToolStep,
  ToolTurnOptions,
} from './registry';
import { jsonSseFrames } from './sse';

type Wire = Record<string, unknown>;
type StreamStep = { step: Wire; argumentDelta?: string; stopped: boolean };
type GeminiEvent = {
  event_type?: unknown;
  index?: unknown;
  step?: unknown;
  delta?: unknown;
  usage?: unknown;
  status?: unknown;
  interaction?: unknown;
};

const endpoint = (base: string, path: string) => `${base.replace(/\/+$/, '')}/${path}`;
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown): value is Wire =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const headers = (apiKey: string) => ({
  'Content-Type': 'application/json',
  ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
});

async function check(response: Response, connection: ProviderConnection) {
  if (response.ok) return;
  await captureErrorBody(response, connection);
  throw new HttpError(
    502,
    `Gemini 服务返回 HTTP ${response.status}，请检查地址、密钥、模型及思考程度`,
  );
}

function reportedUsage(value: unknown): ProviderEvent | undefined {
  if (!record(value)) return;
  const input = value.total_input_tokens;
  const output = value.total_output_tokens;
  const total = value.total_tokens;
  if (count(input) && count(output) && count(total)) {
    const thought = value.total_thought_tokens;
    return {
      type: 'usage',
      usage: { input, output: output + (count(thought) ? thought : 0), total },
    };
  }
}

function visibleText(step: Wire) {
  if (step.type !== 'model_output') return '';
  return list(step.content)
    .map((part) =>
      record(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : '',
    )
    .join('');
}

function applyDelta(state: StreamStep, delta: Wire) {
  const step = state.step;
  if (step.type === 'model_output' && delta.type === 'text' && typeof delta.text === 'string') {
    const content = list(step.content);
    const last = content.at(-1);
    if (record(last) && last.type === 'text' && typeof last.text === 'string')
      last.text += delta.text;
    else content.push({ type: 'text', text: delta.text });
    step.content = content;
    return delta.text;
  }
  if (
    step.type === 'function_call' &&
    delta.type === 'arguments_delta' &&
    typeof delta.arguments === 'string'
  ) {
    state.argumentDelta = (state.argumentDelta ?? '') + delta.arguments;
  } else if (delta.type === 'thought_signature' && typeof delta.signature === 'string') {
    step.signature = delta.signature;
  } else if (step.type === 'thought' && delta.type === 'thought_summary' && record(delta.content)) {
    step.summary = [...list(step.summary), delta.content];
  } else if (step.type === 'model_output' && delta.type === 'text_annotation_delta') {
    const last = list(step.content).at(-1);
    if (record(last) && last.type === 'text')
      last.annotations = [...list(last.annotations), ...list(delta.annotations)];
  }
}

function parseArguments(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new HttpError(502, 'Gemini 返回的工具参数不是完整 JSON');
  }
}

function completeStep({ step, argumentDelta }: StreamStep): Wire {
  if (step.type !== 'function_call') return step;
  const initial = step.arguments;
  if (argumentDelta !== undefined) {
    const prefix = typeof initial === 'string' ? initial : '';
    return { ...step, arguments: parseArguments(prefix + argumentDelta) };
  }
  return {
    ...step,
    arguments: typeof initial === 'string' ? parseArguments(initial) : (initial ?? {}),
  };
}

function toolCalls(steps: Wire[]): ToolCall[] {
  const ids = new Set<string>();
  return steps
    .filter((step) => step.type === 'function_call')
    .map((step) => {
      const { id, name, arguments: args } = step;
      if (
        ids.size >= 16 ||
        typeof id !== 'string' ||
        !id ||
        ids.has(id) ||
        typeof name !== 'string' ||
        !name ||
        !record(args)
      ) {
        throw new HttpError(502, 'Gemini 返回的工具调用无效');
      }
      ids.add(id);
      return { id, name, arguments: args };
    });
}

export class GeminiInteractionsAdapter implements ModelAdapter {
  async discover(connection: ProviderConnection): Promise<string[]> {
    const names = new Set<string>();
    const seen = new Set<string>();
    const signal = AbortSignal.timeout(20_000);
    const url = new URL(endpoint(connection.baseUrl, 'models'));
    url.searchParams.set('pageSize', '100');
    for (let page = 0; page < 10; page++) {
      const response = await providerFetch(connection, url, {
        headers: headers(connection.apiKey),
        signal,
        redirect: 'error',
      });
      await check(response, connection);
      const data: unknown = await response.json();
      if (!record(data) || (data.models !== undefined && !Array.isArray(data.models)))
        throw new HttpError(502, 'Gemini 模型列表格式无效');
      for (const model of list(data.models)) {
        if (!record(model) || typeof model.name !== 'string' || !model.name.startsWith('models/'))
          continue;
        if (
          !Array.isArray(model.supportedGenerationMethods) ||
          model.supportedGenerationMethods.includes('generateContent')
        )
          names.add(model.name.slice('models/'.length));
      }
      const next = data.nextPageToken;
      if (!next || names.size >= 1000) break;
      if (typeof next !== 'string' || seen.has(next))
        throw new HttpError(502, 'Gemini 模型列表分页无效');
      seen.add(next);
      url.searchParams.set('pageToken', next);
    }
    names.delete('');
    return [...names].slice(0, 1000);
  }

  async *generate(
    connection: ProviderConnection,
    model: string,
    messages: ProviderMessage[],
    signal: AbortSignal,
    effort: ReasoningEffort = 'none',
  ): AsyncIterable<ProviderEvent> {
    const body = generationRequest('gemini-interactions', connection, model, messages, effort);
    for await (const event of this.stream(connection, body, signal)) {
      if (event.type !== 'turn') yield event;
      else if (event.turn.calls.length) throw new HttpError(502, 'Gemini 返回了未请求的工具调用');
    }
  }

  generateTurn(
    connection: ProviderConnection,
    model: string,
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    steps: ToolStep[],
    signal: AbortSignal,
    effort: ReasoningEffort = 'none',
    options?: ToolTurnOptions,
  ) {
    const body = generationRequest('gemini-interactions', connection, model, messages, effort, {
      tools,
      steps,
      requireTool: options?.requireTool,
    });
    return this.stream(connection, body, signal);
  }

  private async *stream(
    connection: ProviderConnection,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): AsyncIterable<ToolEvent> {
    const url = new URL(endpoint(connection.baseUrl, 'interactions'));
    url.searchParams.set('alt', 'sse');
    const response = await providerFetch(connection, url, {
      method: 'POST',
      headers: headers(connection.apiKey),
      redirect: 'error',
      signal,
      body: JSON.stringify(body),
    });
    await check(response, connection);
    const steps = new Map<number, StreamStep>();
    const incomplete = 'Gemini 回复未正常完成，已保留生成内容和已上报用量';
    for await (const event of jsonSseFrames<GeminiEvent>(response)) {
      signal.throwIfAborted();
      if (!event || typeof event.event_type !== 'string')
        throw new HttpError(502, 'Gemini 流事件格式无效');
      const interaction = record(event.interaction) ? event.interaction : undefined;
      const usage = reportedUsage(interaction?.usage ?? event.usage);
      if (usage) yield usage;
      const status = interaction?.status ?? event.status;
      if (
        event.event_type === 'error' ||
        status === 'failed' ||
        status === 'cancelled' ||
        (status === 'incomplete' && event.event_type === 'interaction.completed')
      )
        throw new HttpError(502, incomplete);
      if (event.event_type === 'interaction.completed') {
        if (status !== 'completed' && status !== 'requires_action')
          throw new HttpError(502, incomplete);
        const finalSteps = interaction?.steps;
        let continuation: Wire[];
        if (Array.isArray(finalSteps) && finalSteps.length) {
          if (!finalSteps.every(record)) throw new HttpError(502, 'Gemini 续接数据格式无效');
          continuation = finalSteps;
          for (const [index, step] of continuation.entries()) {
            const state = steps.get(index);
            const previous = state ? visibleText(state.step) : '';
            const text = visibleText(step);
            if (text.startsWith(previous) && text.length > previous.length)
              yield { type: 'text', text: text.slice(previous.length) };
          }
        } else {
          const ordered = [...steps.entries()].sort(([a], [b]) => a - b).map(([, step]) => step);
          if (ordered.some((step) => !step.stopped)) throw new HttpError(502, incomplete);
          continuation = ordered.map(completeStep);
        }
        const calls = toolCalls(continuation);
        if (status === 'requires_action' && !calls.length) throw new HttpError(502, incomplete);
        yield { type: 'turn', turn: { calls, continuation } };
        return;
      }
      if (event.event_type === 'step.start') {
        if (
          !count(event.index) ||
          !record(event.step) ||
          typeof event.step.type !== 'string' ||
          steps.has(event.index) ||
          steps.size >= 64
        )
          throw new HttpError(502, 'Gemini 流步骤格式无效');
        steps.set(event.index, { step: event.step, stopped: false });
        const text = visibleText(event.step);
        if (text) yield { type: 'text', text };
      } else if (event.event_type === 'step.delta' || event.event_type === 'step.stop') {
        const state = count(event.index) ? steps.get(event.index) : undefined;
        if (!state || state.stopped) throw new HttpError(502, 'Gemini 流步骤顺序无效');
        if (event.event_type === 'step.stop') state.stopped = true;
        else if (record(event.delta)) {
          const text = applyDelta(state, event.delta);
          if (text) yield { type: 'text', text };
        }
      }
    }
    throw new HttpError(502, incomplete);
  }
}
