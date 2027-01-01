import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/server/app';

const adminPath = '/admin/openai-gateway';
const sdkPath = '/openai/v1';
const officialBase = 'https://api.openai.com/v1';
const upstreamKey = 'fixture-upstream-secret';
const sdkModel = 'upstream-model';
const modelList = {
  object: 'list',
  data: [{ id: sdkModel, object: 'model', created: 1730000000, owned_by: 'upstream-project' }],
};
const localFetch = globalThis.fetch;
const upstreamCalls: Request[] = [];
let respond: (request: Request) => Promise<Response> | Response;
let app: Awaited<ReturnType<typeof createApp>>;
let server: ReturnType<typeof createServer>;
let directory: string;
let origin: string;
let owner: Awaited<ReturnType<typeof register>>;
let other: Awaited<ReturnType<typeof register>>;

function request(
  path: string,
  headers: Record<string, string> = {},
  body?: object,
  method = body ? 'POST' : 'GET',
) {
  return localFetch(origin + '/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(8000),
  });
}

async function register(name: string) {
  const response = await request(
    '/auth/register',
    {},
    { email: name + '@example.test', displayName: name, password: 'fixture' },
  );
  assert.equal(response.status, 201);
  return {
    id: (await response.json()).user.id as string,
    cookie: response.headers.get('set-cookie')!.split(';')[0],
  };
}

async function configure(cookie: string, apiKey: string) {
  const response = await request(adminPath + '/config', { cookie }, { apiKey }, 'PUT');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
}

async function issue(name: string, cookie = owner.cookie) {
  const response = await request(adminPath + '/keys', { cookie }, { name });
  assert.equal(response.status, 201);
  const { key } = await response.json();
  assert.equal(typeof key, 'string');
  assert.notEqual(key, upstreamKey);
  return key as string;
}

const bearer = (key: string) => ({ authorization: 'Bearer ' + key });

function latestUsage() {
  return {
    ...app.kernel.ctx.db.get<Record<string, number | null>>(
      'SELECT input_tokens,output_tokens,total_tokens FROM usage WHERE user_id=? ORDER BY rowid DESC LIMIT 1',
      owner.id,
    ),
  };
}

function latestMetrics() {
  const row = app.kernel.ctx.db.get<{ cached: number | null; durationMs: number }>(
    `SELECT m.cached_input_tokens AS cached, m.duration_ms AS durationMs
     FROM usage u LEFT JOIN openai_gateway_metrics m ON m.usage_id=u.id
     WHERE u.user_id=? ORDER BY u.rowid DESC LIMIT 1`,
    owner.id,
  );
  assert.ok(row && Number.isSafeInteger(row.durationMs) && row.durationMs >= 0);
  return row;
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'kh-openai-gateway-'));
  // Only our client helper may open a socket, and it always targets the loopback app.
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    upstreamCalls.push(req);
    return respond(req);
  };
  app = await createApp({
    port: 0,
    host: '127.0.0.1',
    dataDir: directory,
    secret: 'gateway-fixture-secret-at-least-32-characters',
    secureCookies: false,
    trustProxy: 0,
  });
  server = createServer(app.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  owner = await register('owner');
  other = await register('other');
  assert.equal(app.kernel.ctx.db.get('SELECT id FROM providers LIMIT 1'), undefined);
  assert.deepEqual(await (await request(adminPath, { cookie: owner.cookie })).json(), {
    configured: false,
    keys: [],
  });
  await configure(owner.cookie, upstreamKey);
});

after(async () => {
  try {
    if (server) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    if (app) await app.kernel.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
  } finally {
    globalThis.fetch = localFetch;
  }
});

test('owner-only issuance, one-time plaintext, SDK bearer isolation and revocation', async () => {
  const cookie = { cookie: owner.cookie };
  assert.equal((await request(adminPath)).status, 401);
  assert.equal((await request(adminPath, { cookie: other.cookie })).status, 403);
  assert.equal(
    (
      await request(
        adminPath + '/config',
        { cookie: other.cookie },
        { apiKey: 'member-key' },
        'PUT',
      )
    ).status,
    403,
  );
  const key = await issue('laptop');
  const listing = await (await request(adminPath, cookie)).json();
  assert.deepEqual(Object.keys(listing).sort(), ['configured', 'keys']);
  assert.equal(listing.configured, true);
  assert.ok(!JSON.stringify(listing).includes(key));
  assert.ok(!JSON.stringify(listing).includes(upstreamKey));
  const device = listing.keys.find((entry: { name: string }) => entry.name === 'laptop');
  assert.ok(device.prefix && key.startsWith(device.prefix));
  const stored = app.kernel.ctx.db.get<Record<string, unknown>>(
    'SELECT * FROM openai_gateway_keys WHERE id=?',
    device.id,
  );
  assert.ok(stored);
  assert.ok(!JSON.stringify(stored).includes(key));
  assert.equal((await request(sdkPath + '/models', cookie)).status, 401);
  assert.equal((await request(adminPath, bearer(key))).status, 401);
  assert.equal((await request(sdkPath + '/models', bearer(upstreamKey))).status, 401);
  const { db } = app.kernel.ctx;
  const storedConfig = db.get<{ encrypted_key: string }>(
    'SELECT encrypted_key FROM openai_gateway_upstreams WHERE user_id=? AND is_default=1',
    owner.id,
  );
  assert.ok(storedConfig?.encrypted_key);
  assert.ok(!storedConfig.encrypted_key.includes(upstreamKey));

  db.run("UPDATE users SET role='admin' WHERE id=?", other.id);
  try {
    const otherAdmin = { cookie: other.cookie };
    assert.deepEqual(await (await request(adminPath, otherAdmin)).json(), {
      configured: false,
      keys: [],
    });
    assert.equal((await request(adminPath + '/keys', otherAdmin, { name: 'early' })).status, 400);
    assert.equal(
      (await request(adminPath + '/keys/' + device.id, otherAdmin, {}, 'DELETE')).status,
      404,
    );
    const otherKey = 'second-fixture-official-key';
    const rotated = 'replacement-fixture-official-key';
    await configure(other.cookie, otherKey);
    const otherDevice = await issue('laptop', other.cookie);
    await configure(owner.cookie, rotated);
    respond = () => Response.json(modelList);
    for (const [deviceKey, expected] of [
      [key, rotated],
      [otherDevice, otherKey],
    ]) {
      assert.equal((await request(sdkPath + '/models', bearer(deviceKey))).status, 200);
      assert.equal(upstreamCalls.at(-1)!.headers.get('authorization'), 'Bearer ' + expected);
    }
    for (const update of ["role='user'", 'active=0']) {
      db.run('UPDATE users SET ' + update + ' WHERE id=?', owner.id);
      assert.ok([401, 403].includes((await request(sdkPath + '/models', bearer(key))).status));
      db.run("UPDATE users SET role='admin',active=1 WHERE id=?", owner.id);
    }
  } finally {
    db.run("UPDATE users SET role='admin',active=1 WHERE id=?", owner.id);
    db.run("UPDATE users SET role='user' WHERE id=?", other.id);
    await configure(owner.cookie, upstreamKey);
  }
  assert.equal((await request(adminPath + '/keys/' + device.id, cookie, {}, 'DELETE')).status, 200);
  assert.equal((await request(sdkPath + '/models', bearer(key))).status, 401);
});

test('GET models uses the official catalog and redacts upstream errors', async () => {
  const key = await issue('model discovery');
  const headers = {
    ...bearer(key),
    cookie: owner.cookie,
    'openai-project': 'client-project',
    'x-api-key': 'client-credential',
  };
  const start = upstreamCalls.length;
  const beforeUsage = lastUsageRowId();
  respond = () => Response.json(modelList);
  const listing = await request(sdkPath + '/models', headers);
  assert.equal(listing.status, 200);
  assert.deepEqual(await listing.json(), modelList);
  respond = () =>
    Response.json(
      { error: { message: 'Invalid key: ' + upstreamKey, code: 'invalid_api_key' } },
      { status: 401, headers: { 'set-cookie': 'bad=' + upstreamKey } },
    );
  const failure = await request(sdkPath + '/models', headers);
  assert.equal(failure.status, 401);
  assert.equal(failure.headers.get('set-cookie'), null);
  const error = await failure.json();
  assert.ok(error.error.message);
  assert.ok(!JSON.stringify(error).includes(upstreamKey));
  assert.equal(upstreamCalls.length, start + 2);
  for (const req of upstreamCalls.slice(start)) {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, officialBase + '/models');
    assert.equal(req.redirect, 'error');
    assert.equal(req.headers.get('authorization'), 'Bearer ' + upstreamKey);
    assert.equal(req.headers.get('cookie'), null);
    assert.equal(req.headers.get('openai-project'), null);
    assert.equal(req.headers.get('x-api-key'), null);
  }
  assert.equal(lastUsageRowId(), beforeUsage);
});

test('a disabled site model does not restrict gateway generation or client tools', async () => {
  const headers = bearer(await issue('independent client'));
  const { db, models } = app.kernel.ctx;
  const providerId = randomUUID();
  db.run(
    'INSERT INTO providers(id,name,base_url,encrypted_key,api_mode) VALUES(?,?,?,?,?)',
    providerId,
    'site provider',
    'https://example.test/v1',
    models.encrypt('site-key'),
    'responses',
  );
  db.run(
    'INSERT INTO models(id,provider_id,name,label,enabled,vision,tool_calling) VALUES(?,?,?,?,0,0,0)',
    randomUUID(),
    providerId,
    sdkModel,
    'Site label',
  );
  const body = {
    model: sdkModel,
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [
          { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'x'.repeat(3000) },
          { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
        ],
      },
    ],
    tools: [{ type: 'function', name: 'read_version', parameters: { type: 'object' } }],
    max_output_tokens: 512,
  };
  const start = upstreamCalls.length;
  try {
    respond = () => Response.json({ object: 'response', status: 'completed', output: [] });
    const response = await request(sdkPath + '/responses', headers, body);
    assert.equal(response.status, 200);
    assert.equal(upstreamCalls.length, start + 1);
    const upstream = upstreamCalls[start];
    assert.equal(upstream.url, officialBase + '/responses');
    assert.equal(upstream.headers.get('authorization'), 'Bearer ' + upstreamKey);
    assert.deepEqual(await upstream.json(), { ...body, store: false });
    assert.equal(
      db.get<{ model_name: string }>('SELECT model_name FROM usage ORDER BY rowid DESC LIMIT 1')!
        .model_name,
      '[OpenAI Gateway] ' + sdkModel,
    );
  } finally {
    db.run('DELETE FROM providers WHERE id=?', providerId);
  }
});

test('Responses Lite forwards only the native literal flag for its Responses request', async () => {
  const headers = bearer(await issue('Responses Lite client'));
  const flag = 'x-openai-internal-codex-responses-lite';
  const body = {
    model: sdkModel,
    input: [
      { role: 'user', content: 'Check the version' },
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [{ type: 'function', name: 'read_version' }],
      },
    ],
  };
  const start = upstreamCalls.length;
  respond = () => Response.json({ object: 'response', status: 'completed', output: [] });
  for (const [value, path] of [
    ['true', 'responses'],
    ['other', 'responses'],
    ['true', 'chat/completions'],
  ]) {
    const response = await request(
      sdkPath + '/' + path,
      {
        ...headers,
        [flag]: value,
        'x-openai-internal-unrelated': 'fixture-only',
      },
      path === 'responses'
        ? body
        : { model: sdkModel, messages: [{ role: 'user', content: 'Hi' }] },
    );
    assert.equal(response.status, 200);
  }
  const forwarded = upstreamCalls.slice(start);
  assert.deepEqual(
    forwarded.map((req) => req.headers.get(flag)),
    ['true', null, null],
  );
  for (const req of forwarded) {
    assert.equal(req.headers.get('authorization'), 'Bearer ' + upstreamKey);
    assert.equal(req.headers.get('x-openai-internal-unrelated'), null);
  }
  assert.deepEqual(await forwarded[0].json(), { ...body, store: false });
});

test('generation rejects stored project references before contacting OpenAI', async () => {
  const headers = bearer(await issue('project isolation'));
  const start = upstreamCalls.length;
  for (const body of [
    { input: 'hello', previous_response_id: 'resp_fixture' },
    { input: 'hello', store: true },
    { input: 'hello', tools: [{ type: 'file_search', vector_store_ids: ['vs_fixture'] }] },
    { input: [{ type: 'additional_tools', tools: [{ type: 'file_search' }] }] },
    { input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_fixture' }] }] },
  ]) {
    const response = await request(sdkPath + '/responses', headers, { model: sdkModel, ...body });
    assert.equal(response.status, 400);
  }
  assert.equal(upstreamCalls.length, start);
});

test('Responses uses server credentials and supports an explicit two-turn function-call replay', async () => {
  const headers = {
    ...bearer(await issue('tool client')),
    cookie: owner.cookie,
    'x-api-key': 'untrusted-client-value',
  };
  const tools = [
    {
      type: 'function',
      name: 'read_version',
      description: 'Read the current fixture version',
      parameters: { type: 'object', properties: {} },
    },
  ];
  const call = {
    type: 'function_call',
    call_id: 'call_fixture',
    name: 'read_version',
    arguments: '{}',
  };
  const result = { type: 'function_call_output', call_id: call.call_id, output: '1.0' };
  const prompt = { role: 'user', content: 'What version is installed?' };
  const initial = { model: sdkModel, input: [prompt], tools };
  const replay = { ...initial, input: [prompt, call, result] };
  const start = upstreamCalls.length;
  const sent: Record<string, unknown>[] = [];
  respond = async (req) => {
    sent.push(await req.json());
    return Response.json(
      {
        id: 'resp_fixture',
        object: 'response',
        status: 'completed',
        output: sent.length === 1 ? [call] : [],
        usage: {
          input_tokens: 6,
          output_tokens: 2,
          total_tokens: 8,
          input_tokens_details: { cached_tokens: sent.length === 1 ? 0 : 0.5 },
        },
      },
      { headers: { 'set-cookie': 'should-not-reach-client=true' } },
    );
  };
  for (const [index, body] of [initial, replay].entries()) {
    const response = await request(sdkPath + '/responses', headers, body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    const payload = await response.json();
    if (index === 0) assert.deepEqual(payload.output, [call]);
    assert.equal(latestMetrics().cached, index === 0 ? 0 : null);
    assert.deepEqual(sent[index].input, body.input);
    assert.deepEqual(sent[index].tools, tools);
    assert.equal(sent[index].store, false);
  }
  for (const req of upstreamCalls.slice(start)) {
    assert.equal(req.url, officialBase + '/responses');
    assert.equal(req.headers.get('authorization'), 'Bearer ' + upstreamKey);
    assert.equal(req.headers.get('cookie'), null);
    assert.equal(req.headers.get('x-api-key'), null);
  }
  assert.equal(upstreamCalls.length, start + 2);
  const rejected = await request(sdkPath + '/responses', headers, {
    ...initial,
    previous_response_id: 'resp_other_owner',
  });
  assert.ok(rejected.status >= 400 && rejected.status < 500);
  assert.equal(upstreamCalls.length, start + 2);
});

test('Responses replays native Codex history in order on tool continuation and resume', async () => {
  const headers = bearer(await issue('native replay'));
  const prompt = { role: 'user', content: 'Inspect a file' };
  const toolCall = {
    type: 'function_call',
    call_id: 'call_fixture',
    name: 'read',
    arguments: '{}',
  };
  const output = [
    {
      type: 'agent_message',
      id: 'amsg_fixture',
      author: 'helper',
      recipient: 'main',
      content: [
        { type: 'input_text', text: 'handoff' },
        { type: 'encrypted_content', encrypted_content: 'opaque-agent-payload' },
      ],
    },
    { type: 'context_compaction', id: 'cmp_fixture', encrypted_content: 'opaque-summary' },
    { type: 'compaction_summary', encrypted_content: 'opaque-legacy-summary' },
    { type: 'image_generation_call', id: 'ig_partial', result: 'aW1n', status: 'generating' },
    { type: 'image_generation_call', id: 'ig_fixture', result: 'ZmFrZQ==', status: 'completed' },
    toolCall,
  ];
  const inputs: unknown[] = [];
  respond = async (req) => {
    const body = await req.json();
    assert.equal(req.url, officialBase + '/responses');
    assert.equal(body.store, false);
    inputs.push(body.input);
    return Response.json({
      object: 'response',
      status: 'completed',
      output: inputs.length === 1 ? output : [],
    });
  };
  const post = (input: unknown[]) =>
    request(sdkPath + '/responses', headers, { model: sdkModel, input });
  const first = await post([prompt]);
  assert.equal(first.status, 200);
  const emitted = (await first.json()).output;
  assert.deepEqual(emitted, output);
  const toolHistory = [
    prompt,
    ...emitted,
    { type: 'function_call_output', call_id: toolCall.call_id, output: 'fixture' },
  ];
  assert.equal((await post(toolHistory)).status, 200);
  const resumed = [...toolHistory, { role: 'user', content: 'Continue' }];
  assert.equal((await post(resumed)).status, 200);
  assert.deepEqual(inputs, [[prompt], toolHistory, resumed]);
});

test('Responses forwards stateless Codex controls and image generation settings intact', async () => {
  const headers = bearer(await issue('native controls'));
  const imageTool = {
    type: 'image_generation',
    input_image_mask: { image_url: 'data:image/png;base64,AA==' },
  };
  const payload = {
    model: sdkModel,
    input: [
      { type: 'configuration_update', reasoning: { effort: 'high' } },
      { role: 'user', content: 'Edit the image' },
      {
        type: 'tool_search_call',
        execution: 'client',
        arguments: { query: 'edit an image' },
        call_id: 'search_fixture',
      },
      {
        type: 'tool_search_output',
        execution: 'client',
        status: 'completed',
        tools: [imageTool],
        call_id: 'search_fixture',
      },
      { type: 'compaction_trigger' },
    ],
    tools: [{ type: 'tool_search', execution: 'client' }, imageTool],
  };
  const start = upstreamCalls.length;
  respond = () => Response.json({ object: 'response', status: 'completed', output: [] });
  const response = await request(sdkPath + '/responses', headers, payload);
  assert.equal(response.status, 200);
  assert.equal(upstreamCalls.length, start + 1);
  assert.deepEqual(await upstreamCalls[start].json(), { ...payload, store: false });
});

test('Responses rejects references and incomplete history locally with redacted field diagnostics', async () => {
  const headers = bearer(await issue('replay diagnostics'));
  const privateValue = 'private-fixture-value';
  const prompt = { role: 'user', content: privateValue };
  const cases = [
    [{ type: 'item_reference', id: privateValue }, 'stored_reference_not_supported', 'type'],
    [{ type: privateValue, content: 'inline' }, 'unsupported_item_type', 'type'],
    [{ type: 'message', id: privateValue }, 'invalid_replay_item', 'content'],
    [
      { type: 'agent_message', author: 'helper', recipient: 'main', content: [] },
      'invalid_replay_item',
      'content',
    ],
    [{ type: 'context_compaction', id: privateValue }, 'invalid_replay_item', 'encrypted_content'],
    [
      { type: 'image_generation_call', id: privateValue, status: 'completed', result: null },
      'invalid_replay_item',
      'result',
    ],
    [
      { role: 'user', content: [{ type: 'input_file', file_id: privateValue }] },
      'stored_reference_not_supported',
      'content[0].file_id',
    ],
  ] as const;
  const start = upstreamCalls.length;
  for (const [invalid, code, field] of cases) {
    const response = await request(sdkPath + '/responses', headers, {
      model: sdkModel,
      input: [prompt, invalid],
    });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.type, 'invalid_request_error');
    assert.equal(error.code, code);
    assert.equal(error.param, 'input[1].' + field);
    assert.ok(!JSON.stringify(error).includes(privateValue));
  }
  const remoteMask = await request(sdkPath + '/responses', headers, {
    model: sdkModel,
    input: [prompt],
    tools: [{ type: 'image_generation', input_image_mask: { file_id: privateValue } }],
  });
  assert.equal(remoteMask.status, 400);
  const { error } = await remoteMask.json();
  assert.equal(error.code, 'stored_reference_not_supported');
  assert.equal(error.param, 'tools[0].input_image_mask.file_id');
  assert.ok(!JSON.stringify(error).includes(privateValue));
  for (const [invalid, param, code] of [
    [
      { previous_response_id: privateValue },
      'previous_response_id',
      'stored_reference_not_supported',
    ],
    [{ store: true }, 'store', 'invalid_request'],
  ] as const) {
    const response = await request(sdkPath + '/responses', headers, {
      model: sdkModel,
      input: [prompt],
      ...invalid,
    });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, code);
    assert.equal(error.param, param);
    assert.ok(!JSON.stringify(error).includes(privateValue));
  }
  assert.equal(upstreamCalls.length, start);
});

test('Chat Completions delivers SSE before completion and records the final upstream usage once', async () => {
  const headers = bearer(await issue('streaming client'));
  const { db } = app.kernel.ctx;
  const count = () =>
    db.get<{ n: number }>('SELECT count(*) AS n FROM usage WHERE user_id=?', owner.id)!.n;
  const before = count();
  const event = (body: object | string) =>
    new TextEncoder().encode(
      'data: ' + (typeof body === 'string' ? body : JSON.stringify(body)) + '\n\n',
    );
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  respond = async (req) => {
    assert.equal(req.url, officialBase + '/chat/completions');
    const body = await req.json();
    assert.equal(body.model, sdkModel);
    assert.deepEqual(body.stream_options, { include_usage: true });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(
            event({
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: 'early' } }],
            }),
          );
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const response = await request(sdkPath + '/chat/completions', headers, {
    model: sdkModel,
    messages: [{ role: 'user', content: 'hello' }],
    stream: true,
    stream_options: { include_usage: false },
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!text.includes('early')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await delay(30);
    controller.enqueue(
      event({
        choices: [],
        usage: {
          prompt_tokens: 2,
          completion_tokens: 1,
          total_tokens: 3,
          prompt_tokens_details: { cached_tokens: 1 },
        },
      }),
    );
    controller.enqueue(
      event({
        choices: [],
        usage: {
          prompt_tokens: 8,
          completion_tokens: 5,
          total_tokens: 13,
          prompt_tokens_details: { cached_tokens: 6 },
        },
      }),
    );
    controller.enqueue(event({ choices: [], usage: { total_tokens: 13 } }));
    controller.enqueue(event('[DONE]'));
    controller.close();
  }
  for (let part = await reader.read(); !part.done; part = await reader.read())
    text += decoder.decode(part.value, { stream: true });
  assert.match(text, /\[DONE\]/);
  assert.equal(count(), before + 1);
  assert.deepEqual(latestUsage(), { input_tokens: 8, output_tokens: 5, total_tokens: 13 });
  const metrics = latestMetrics();
  assert.equal(metrics.cached, 6);
  assert.ok(
    metrics.durationMs >= 20,
    'Streaming duration includes time before the last usage frame',
  );
});

function lastUsageRowId() {
  return app.kernel.ctx.db.get<{ id: number }>('SELECT COALESCE(MAX(rowid),0) AS id FROM usage')!
    .id;
}

async function waitForNextUsage(afterId: number) {
  for (let i = 0; i < 100; i++) {
    const result = app.kernel.ctx.db.get<{
      status: string;
      input_tokens: number | null;
      output_tokens: number | null;
      total_tokens: number | null;
    }>(
      'SELECT status,input_tokens,output_tokens,total_tokens FROM usage WHERE rowid>? AND user_id=? ORDER BY rowid LIMIT 1',
      afterId,
      owner.id,
    );
    if (result) return { ...result };
    await delay(10);
  }
  assert.fail('Expected a gateway usage row after the client disconnected');
}

test('Responses commits completion when the SDK disconnects at response.completed before upstream EOF', async () => {
  const headers = bearer(await issue('responses terminal'));
  const afterId = lastUsageRowId();
  const terminal = {
    type: 'response.completed',
    response: {
      id: 'resp_done',
      status: 'completed',
      usage: {
        input_tokens: 14,
        output_tokens: 3,
        total_tokens: 17,
        input_tokens_details: { cached_tokens: 10 },
      },
    },
  };
  respond = (req) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: response.completed\ndata: ' + JSON.stringify(terminal) + '\n\n',
            ),
          );
          // Leave the body open until the gateway releases the completed request or its client disconnects.
          req.signal.addEventListener('abort', () => controller.error(req.signal.reason), {
            once: true,
          });
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  const response = await request(sdkPath + '/responses', headers, {
    model: sdkModel,
    input: 'hello',
    stream: true,
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('\n\n')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    received += decoder.decode(value, { stream: true });
  }
  assert.match(received, /"type":"response.completed"/);
  await reader.cancel();
  assert.deepEqual(await waitForNextUsage(afterId), {
    status: 'complete',
    input_tokens: 14,
    output_tokens: 3,
    total_tokens: 17,
  });
  assert.equal(latestMetrics().cached, 10);
});

test('disconnecting an SDK stream cancels its upstream request', async () => {
  const headers = bearer(await issue('disconnect'));
  const afterId = lastUsageRowId();
  let signal: AbortSignal | undefined;
  respond = (req) => {
    signal = req.signal;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
          req.signal.addEventListener('abort', () => controller.error(req.signal.reason), {
            once: true,
          });
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const response = await request(sdkPath + '/chat/completions', headers, {
    model: sdkModel,
    messages: [{ role: 'user', content: 'hello' }],
    stream: true,
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  assert.ok(signal);
  const cancelled = once(signal, 'abort', { signal: AbortSignal.timeout(3000) });
  await reader.cancel();
  await cancelled;
  assert.equal((await waitForNextUsage(afterId)).status, 'cancelled');
  assert.equal(latestMetrics().cached, null);
});

test('upstream error does not reflect credentials and missing usage remains NULL', async () => {
  const headers = bearer(await issue('error handling'));
  respond = () =>
    Response.json(
      { error: { message: 'Incorrect API key provided: ' + upstreamKey } },
      { status: 401 },
    );
  const response = await request(sdkPath + '/chat/completions', headers, {
    model: sdkModel,
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.ok(response.status >= 400);
  const error = await response.json();
  assert.ok(error.error.message);
  assert.ok(!JSON.stringify(error).includes(upstreamKey));
  assert.deepEqual(latestUsage(), { input_tokens: null, output_tokens: null, total_tokens: null });
  assert.equal(latestMetrics().cached, null);
});

async function quotaClient(keyCount: number) {
  const routeGroup = randomUUID();
  const admin = { cookie: owner.cookie };
  for (let i = 0; i < keyCount; i++) {
    const name = routeGroup + '-' + i;
    const added = await request(adminPath + '/upstreams', admin, {
      name,
      apiKey: 'fixture-' + name,
      routeGroup,
    });
    assert.equal(added.status, 201);
  }
  const issued = await request(adminPath + '/keys', admin, { name: routeGroup, routeGroup });
  assert.equal(issued.status, 201);
  return bearer((await issued.json()).key);
}

function eventStream(id: string, ...events: object[]) {
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream', 'x-request-id': id },
  });
}

const quotaError = { code: 'credit_balance_exhausted', message: 'private refusal detail' };
const streamRequest = { model: sdkModel, input: 'hello', stream: true };

test('empty SSE preludes and explicit quota refusals can hand off twice without leaking failed response ids', async () => {
  const headers = await quotaClient(3);
  const start = upstreamCalls.length;
  const opening = { id: 'old-id', status: 'in_progress', usage: null, output: [] };
  const success = { id: 'only-public-id', status: 'completed', usage: { total_tokens: 9 } };
  respond = () => {
    switch (upstreamCalls.length - start) {
      case 1:
        return eventStream(
          'first-attempt',
          { type: 'response.created', response: opening, sequence_number: 0 },
          { type: 'response.in_progress', response: opening, sequence_number: 1 },
          {
            type: 'response.failed',
            response: { ...opening, status: 'failed', error: quotaError },
          },
        );
      case 2:
        return Response.json(
          { error: { code: 'insufficient_quota' } },
          {
            status: 429,
            headers: { 'retry-after': '8', 'x-request-id': 'second-attempt' },
          },
        );
      default:
        return eventStream(
          'final-attempt',
          {
            type: 'response.created',
            response: { ...opening, id: success.id },
            sequence_number: 0,
          },
          { type: 'response.completed', response: success, sequence_number: 1 },
        );
    }
  };
  const answer = await request(sdkPath + '/responses', headers, streamRequest);
  const text = await answer.text();
  assert.match(text, /only-public-id/);
  assert.doesNotMatch(text, /old-id|private refusal|response.failed|credit_balance_exhausted/);
  assert.equal(text.match(/response.created/g)?.length, 1);
  assert.equal(answer.headers.get('x-request-id'), 'final-attempt');
  assert.equal(answer.headers.get('retry-after'), null);
  const sent = upstreamCalls.slice(start);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((req) => req.headers.get('authorization'))).size, 3);
  for (const req of sent) assert.deepEqual(await req.json(), { ...streamRequest, store: false });
  const rows = app.kernel.ctx.db.all<{
    attempt_no: number;
    http_status: number;
    cost_state: string;
    reserved_micros: number;
    cost_micros: number | null;
  }>(
    'SELECT * FROM openai_gateway_attempts WHERE request_id=? ORDER BY attempt_no',
    answer.headers.get('x-drift-request-id'),
  );
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows
      .slice(0, 2)
      .map((row) => [
        row.attempt_no,
        row.http_status,
        row.cost_state,
        row.reserved_micros,
        row.cost_micros,
      ]),
    [
      [1, 200, 'rejected', 0, 0],
      [2, 429, 'rejected', 0, 0],
    ],
  );
  assert.equal(rows[2].attempt_no, 3);
  assert.equal(latestUsage().total_tokens, 9);
});

test('HTTP 200 JSON refusal and Chat Completions SSE refusal both skip the exhausted key', async () => {
  for (const stream of [false, true]) {
    const headers = await quotaClient(2);
    const start = upstreamCalls.length;
    respond = () => {
      if (upstreamCalls.length === start + 1)
        return stream
          ? eventStream('unavailable', { error: quotaError })
          : Response.json({ error: quotaError }, { headers: { 'x-request-id': 'unavailable' } });
      return Response.json({ choices: [{ message: { content: 'done' } }] });
    };
    const body = { model: sdkModel, messages: [{ role: 'user', content: 'hello' }], stream };
    const answer = await request(sdkPath + '/chat/completions', headers, body);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('x-request-id'), null);
    assert.equal((await answer.json()).choices[0].message.content, 'done');
    assert.equal(upstreamCalls.length - start, 2);
    const again = await request(sdkPath + '/chat/completions', headers, body);
    assert.equal(again.status, 200);
    assert.equal(upstreamCalls.length - start, 3);
    assert.equal(
      upstreamCalls.at(-1)!.headers.get('authorization'),
      upstreamCalls.at(-2)!.headers.get('authorization'),
    );
  }
});

test('the final upstream quota error remains visible when there is no authorized fallback', async () => {
  for (const stream of [false, true]) {
    const headers = await quotaClient(1);
    respond = () =>
      stream
        ? eventStream('last-upstream', { type: 'error', ...quotaError })
        : Response.json({ error: quotaError });
    const answer = await request(sdkPath + '/responses', headers, { ...streamRequest, stream });
    assert.equal(answer.status, stream ? 200 : 429);
    const text = await answer.text();
    assert.match(text, /credit_balance_exhausted/);
    assert.doesNotMatch(text, /private refusal/);
    if (stream) assert.match(text, /event: error/);
  }
});

test('output, tool execution, reported usage and uncertain stream events prevent replay', async () => {
  const failed = {
    type: 'response.failed',
    response: { status: 'failed', error: quotaError, output: [] },
  };
  for (const payload of [
    { type: 'response.output_item.added', item: { type: 'function_call', name: 'exec_command' } },
    { type: 'response.in_progress', response: { usage: { total_tokens: 1 }, output: [] } },
    { type: 'response.created', response: { output: [{ type: 'web_search_call' }] } },
    { type: 'unknown_event' },
  ]) {
    const headers = await quotaClient(2);
    const start = upstreamCalls.length;
    respond = () => eventStream('started', payload, failed);
    const answer = await request(sdkPath + '/responses', headers, streamRequest);
    const text = await answer.text();
    assert.match(text, /credit_balance_exhausted/);
    assert.equal(upstreamCalls.length - start, 1);
  }
});

test(
  'cancelling during the SSE prelude stops the active request without a second attempt',
  { timeout: 8000 },
  async () => {
    const headers = await quotaClient(2);
    const start = upstreamCalls.length;
    const afterId = lastUsageRowId();
    const client = new AbortController();
    let notify!: () => void;
    const opening = new Promise<void>((resolve) => {
      notify = resolve;
    });
    respond = (req) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"response.created","response":{"output":[]}}\n\n',
              ),
            );
            req.signal.addEventListener(
              'abort',
              () => {
                controller.error(req.signal.reason);
              },
              { once: true },
            );
            notify();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const response = localFetch(origin + '/api' + sdkPath + '/responses', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(streamRequest),
      signal: AbortSignal.any([client.signal, AbortSignal.timeout(5000)]),
    });
    await opening;
    client.abort();
    await assert.rejects(response, { name: 'AbortError' });
    assert.equal((await waitForNextUsage(afterId)).status, 'cancelled');
    assert.equal(upstreamCalls.length - start, 1);
  },
);
