import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { checkContextBudget } from '../src/adapters/context-budget';
import { GeminiInteractionsAdapter } from '../src/adapters/gemini-interactions';
import { generationRequest } from '../src/adapters/generation-request';
import type { ProviderConnection } from '../src/adapters/registry';
import { testModelConnection } from '../src/features/models/connection-test';
import { createApp } from '../src/server/app';
import { imageData } from './mock-provider';

const connection = {
  apiMode: 'gemini-interactions',
  baseUrl: 'https://fixture.invalid/v1beta',
  apiKey: 'fixture-gemini-secret',
} satisfies ProviderConnection;
const usage = {
  total_input_tokens: 7,
  total_output_tokens: 3,
  total_thought_tokens: 2,
  total_tokens: 12,
};
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const textSteps = (text: string) => [
  { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
  { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
  { event_type: 'step.stop', index: 0, usage },
];
const completed = (status: string, steps?: unknown[]) => ({
  event_type: 'interaction.completed',
  interaction: { status, usage, steps },
});

function toolSteps(name: string, args: object) {
  const json = JSON.stringify(args);
  return [
    { event_type: 'step.start', index: 0, step: { type: 'thought' } },
    {
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_signature', signature: 'opaque' },
    },
    { event_type: 'step.stop', index: 0 },
    { event_type: 'step.start', index: 1, step: { type: 'function_call', id: 'call-1', name } },
    {
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'arguments_delta', arguments: json.slice(0, 8) },
    },
    {
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'arguments_delta', arguments: json.slice(8) },
    },
    { event_type: 'step.stop', index: 1 },
    completed('requires_action'),
  ];
}

async function listen(server: Server) {
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test('Gemini source supports saved diagnostics and an authorized Harness tool round trip', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'drift-gemini-'));
  const upstream = express();
  upstream.use(express.json());
  const requests: Record<string, any>[] = [];
  const keys: unknown[] = [];
  const alt: unknown[] = [];
  const cursors: unknown[] = [];
  upstream.get('/v1beta/models', (req, res) => {
    keys.push(req.headers['x-goog-api-key']);
    cursors.push(req.query.pageToken);
    if (req.query.pageToken === 'next')
      return res.json({
        models: [{ name: 'models/gemini-other', supportedGenerationMethods: ['generateContent'] }],
      });
    return res.json({
      models: [
        { name: 'models/gemini-fixture', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-embedding', supportedGenerationMethods: ['embedContent'] },
      ],
      nextPageToken: 'next',
    });
  });
  upstream.post('/v1beta/interactions', (req, res) => {
    keys.push(req.headers['x-goog-api-key']);
    alt.push(req.query.alt);
    const body = req.body;
    requests.push(body);
    const result = body.input.find((step: { type: string }) => step.type === 'function_result');
    const probe = body.tools?.some((tool: { name: string }) => tool.name === 'read_probe');
    let events: unknown[];
    if (result) {
      const payload = JSON.parse(result.result[0].text);
      const answer = probe ? payload.verificationCode : '工作区资料已读取。';
      events = [
        ...textSteps(answer),
        completed('completed', [
          { type: 'model_output', content: [{ type: 'text', text: answer }] },
        ]),
      ];
    } else if (probe) {
      events = toolSteps('read_probe', { name: 'probe.txt' });
    } else if (body.tools?.some((tool: { name: string }) => tool.name === 'workspace_list')) {
      events = toolSteps('workspace_list', { collection: 'documents', offset: 0 });
    } else {
      events = [...textSteps('你好'), completed('completed')];
    }
    res.type('text/event-stream').end(events.map(frame).join(''));
  });
  const mock = upstream.listen(0, '127.0.0.1');
  const baseUrl = (await listen(mock)) + '/v1beta';
  t.after(async () => {
    await close(mock);
    await rm(dir, { recursive: true, force: true });
  });

  const application = await createApp({
    dataDir: dir,
    secret: 'gemini-fixture-application-secret-for-tests',
    port: 0,
    host: '127.0.0.1',
    secureCookies: false,
    trustProxy: 0,
  });
  const server = application.app.listen(0, '127.0.0.1');
  const api = (await listen(server)) + '/api';
  t.after(async () => {
    await close(server);
    await application.kernel.stop();
  });
  const request = (path: string, cookie = '', method = 'GET', body?: unknown) =>
    fetch(api + path, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const read = async (path: string, cookie: string, method = 'GET', body?: unknown) => {
    const response = await request(path, cookie, method, body);
    if (!response.ok) assert.fail(path + ': ' + response.status + ' ' + (await response.text()));
    return response.json();
  };
  const register = async (name: string) => {
    const response = await request('/auth/register', '', 'POST', {
      email: name + '@example.test',
      displayName: name,
      password: 'fixture',
    });
    assert.equal(response.status, 201);
    return {
      cookie: response.headers.get('set-cookie')!.split(';')[0],
      id: (await response.json()).user.id,
    };
  };
  const admin = await register('Admin');
  const member = await register('Member');
  const source = { ...connection, baseUrl, name: 'Google AI Studio' };
  assert.deepEqual(await read('/admin/providers/discover', admin.cookie, 'POST', source), {
    models: ['gemini-fixture', 'gemini-other'],
  });
  assert.deepEqual(cursors, [undefined, 'next']);
  assert.deepEqual(await read('/admin/providers', admin.cookie), []);
  assert.equal(requests.length, 0);

  const { id: providerId } = await read('/admin/providers', admin.cookie, 'POST', source);
  const providers = await read('/admin/providers', admin.cookie);
  assert.equal(providers[0].apiMode, 'gemini-interactions');
  assert.ok(!JSON.stringify(providers).includes(connection.apiKey));
  const { id: modelId } = await read('/admin/models', admin.cookie, 'POST', {
    providerId,
    name: 'gemini-fixture',
    label: 'Gemini',
    vision: true,
    toolCalling: true,
    contextWindowTokens: 16000,
    maxOutputTokens: 512,
  });
  assert.deepEqual(await read('/models', member.cookie), []);
  const path = '/admin/models/' + modelId;
  const probe = await read(path + '/test', admin.cookie, 'POST', { reasoningEffort: 'low' });
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.usage, { input: 7, output: 5, total: 12 });
  assert.equal(probe.diagnostics.request.headers['x-goog-api-key'], '[REDACTED]');
  assert.equal(requests[0].store, false);
  assert.equal(requests[0].stream, true);
  assert.deepEqual(requests[0].generation_config, {
    max_output_tokens: 512,
    thinking_level: 'low',
  });
  const max = await read(path + '/test', admin.cookie, 'POST', { reasoningEffort: 'max' });
  assert.equal(max.ok, false);
  assert.match(max.error, /Max/);
  assert.equal(requests.length, 1);

  const tools = await read(path + '/test', admin.cookie, 'POST', { mode: 'tools' });
  assert.equal(tools.ok, true, tools.error);
  assert.equal(tools.toolRounds.length, 2);
  assert.deepEqual(tools.usage, { input: 14, output: 10, total: 24 });
  assert.deepEqual(requests[2].input.slice(1, 3), [
    { type: 'thought', signature: 'opaque' },
    { type: 'function_call', id: 'call-1', name: 'read_probe', arguments: { name: 'probe.txt' } },
  ]);
  assert.equal(requests[2].input[3].type, 'function_result');
  assert.equal(requests[2].input[3].call_id, 'call-1');

  await read(path, admin.cookie, 'PATCH', {
    enabled: true,
    vision: true,
    label: 'Gemini',
    userIds: [member.id],
  });
  const { id: chatId } = await read('/conversations', member.cookie, 'POST', {});
  const chat = '/conversations/' + chatId;
  await read(chat + '/messages', member.cookie, 'POST', {
    modelId,
    content: '列出工作区资料',
    images: [{ name: 'pixel.png', data: imageData }],
  });
  await (await request(chat + '/events', member.cookie)).text();
  const history = await read(chat, member.cookie);
  assert.equal(history.messages[1].status, 'complete');
  assert.equal(history.messages[1].content, '工作区资料已读取。');
  assert.deepEqual(history.messages[1].usage, { input: 14, output: 10, total: 24 });
  assert.deepEqual(
    requests[3].input
      .flatMap((step: { content?: unknown[] }) => step.content ?? [])
      .find((part: { type?: string }) => part.type === 'image'),
    { type: 'image', mime_type: 'image/png', data: imageData.split(',')[1] },
  );
  assert.equal(
    requests[4].input.find((step: { type: string }) => step.type === 'function_result').name,
    'workspace_list',
  );
  assert.ok(keys.every((key) => key === connection.apiKey));
  assert.ok(alt.every((value) => value === 'sse'));
});

test('Gemini keeps partial output and cumulative usage when the stream ends without completion', async (t) => {
  const events = textSteps('已收到的正文');
  const data = new TextEncoder().encode(events.map(frame).join(''));
  const split = data.findIndex((byte) => byte > 127) + 1;
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(data.slice(0, split));
            controller.enqueue(data.slice(split));
            controller.close();
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  const result = await testModelConnection(
    new GeminiInteractionsAdapter(),
    connection,
    'gemini-fixture',
    'none',
  );
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.output, '已收到的正文');
  assert.deepEqual(result.usage, { input: 7, output: 5, total: 12 });
});

test('Gemini request budgets include tool continuation and reserve configured output tokens', () => {
  const body = generationRequest(
    'gemini-interactions',
    connection,
    'gemini-fixture',
    [
      { role: 'user', content: '询问' },
      { role: 'assistant', content: '历史答案' },
    ],
    'none',
    {
      requireTool: true,
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
      steps: [
        {
          turn: { calls: [], continuation: [{ type: 'thought', signature: 'a'.repeat(2500) }] },
          results: [],
          steering: ['追加内容'],
        },
      ],
    },
  );
  assert.deepEqual(body.generation_config, { tool_choice: 'any' });
  assert.deepEqual((body.input as unknown[]).at(-1), {
    type: 'user_input',
    content: [{ type: 'text', text: '追加内容' }],
  });
  const budget = { ...connection, contextWindowTokens: 2000 };
  assert.doesNotThrow(() => checkContextBudget(budget, body));
  assert.throws(
    () =>
      checkContextBudget(budget, {
        ...body,
        generation_config: { max_output_tokens: 1600 },
      }),
    /输入估算/,
  );
});
