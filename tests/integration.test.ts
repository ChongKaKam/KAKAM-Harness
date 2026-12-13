import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/server/app';
import type { Config } from '../src/server/config';
import { mockProvider, imageData } from './mock-provider';
import { accentColors } from '../src/shared/appearance';
const password = 'Test-password-123456';
let app: Awaited<ReturnType<typeof createApp>>;
let mock: Awaited<ReturnType<typeof mockProvider>>;
let server: ReturnType<typeof createServer>;
let config: Config;
let url: string;
let directory: string;
let admin: string;
let alice: string;
let bob: string;
let aliceId: string;
let providerId: string;
let modelId: string;
let conversationId: string;
async function request(
  path: string,
  cookie?: string,
  method = 'GET',
  body?: unknown,
  headers?: Record<string, string>,
) {
  return fetch(`${url}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
}
async function json(path: string, cookie?: string, method = 'GET', body?: unknown) {
  const response = await request(path, cookie, method, body);
  const data = await response.json();
  assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
  return data;
}
async function submitStream(id: string, cookie: string, input: unknown) {
  const accepted = await request(`/conversations/${id}/messages`, cookie, 'POST', input);
  assert.equal(accepted.status, 202, await accepted.text());
  return request(`/conversations/${id}/events`, cookie);
}
async function login(username: string) {
  const response = await request('/auth/login', undefined, 'POST', {
    email: `${username}@example.test`,
    password,
  });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie')!.split(';')[0];
}
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'kh-test-'));
  mock = await mockProvider();
  config = {
    port: 0,
    host: '127.0.0.1',
    dataDir: directory,
    secret: 'integration-test-secret-at-least-32-characters',
    secureCookies: false,
    trustProxy: 0,
  };
  app = await createApp(config);
  server = createServer(app.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal((await json('/auth/status')).needsSetup, true);
  const registrations = await Promise.all(
    ['admin', 'second'].map((username) =>
      request('/auth/register', undefined, 'POST', {
        email: `${username}@example.test`,
        displayName: username,
        password,
        role: 'admin',
      }),
    ),
  );
  const registered = await Promise.all(registrations.map((r) => r.json()));
  assert.equal(registered.filter((d) => d.user.role === 'admin').length, 1);
  // Avoid relying on which concurrent hash finishes first for later administrator tests.
  const owner = registered.find((d) => d.user.role === 'admin').user.email;
  if (owner !== 'admin@example.test') {
    app.kernel.ctx.db.run(
      "UPDATE users SET role=CASE email WHEN 'admin@example.test' THEN 'admin' ELSE 'user' END",
    );
  }
  admin = await login('admin');
});
after(async () => {
  if (server)
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    });
  if (app) await app.kernel.stop();
  if (mock) await mock.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
test('authentication, CSRF and bootstrap protection', async () => {
  assert.equal((await request('/models')).status, 401);
  assert.equal(
    (
      await request('/auth/login', undefined, 'POST', {
        email: 'admin@example.test',
        password: 'wrong',
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request(
        '/auth/login',
        undefined,
        'POST',
        { email: 'admin@example.test', password },
        { Origin: 'https://evil.example' },
      )
    ).status,
    403,
  );
  const who = await json('/auth/me', admin);
  assert.equal(who.user.role, 'admin');
  assert.equal(who.user.passwordHash, undefined);
  assert.equal(
    (await request(`/admin/users/${who.user.id}`, admin, 'PATCH', { active: false })).status,
    400,
  );
});
test('create users, enforce admin APIs and keep provider keys encrypted', async () => {
  aliceId = (
    await json('/admin/users', admin, 'POST', {
      email: 'alice@example.test',
      displayName: 'Alice',
      password,
      role: 'user',
    })
  ).id;
  await json('/admin/users', admin, 'POST', {
    email: 'bob@example.test',
    displayName: 'Bob',
    password,
    role: 'user',
  });
  alice = await login('alice');
  bob = await login('bob');
  for (const path of ['/admin/users', '/admin/providers', '/admin/models'])
    assert.equal((await request(path, alice)).status, 403);
  providerId = (
    await json('/admin/providers', admin, 'POST', {
      name: 'Local test',
      baseUrl: mock.url,
      apiKey: 'secret-test-provider-key',
    })
  ).id;
  const providers = await json('/admin/providers', admin);
  assert.equal(providers[0].hasKey, true);
  assert.ok(!JSON.stringify(providers).includes('secret-test-provider-key'));
  const persisted = app.kernel.ctx.db.get<{ encrypted_key: string }>(
    'SELECT encrypted_key FROM providers WHERE id=?',
    providerId,
  )!;
  assert.ok(!persisted.encrypted_key.includes('secret-test-provider-key'));
});
test('source health checks run automatically without making paid model requests', async () => {
  const badId = (
    await json('/admin/providers', admin, 'POST', {
      name: 'Unavailable source',
      baseUrl: mock.url.replace(/\/v1$/, '/unavailable'),
      apiKey: 'fixture',
    })
  ).id;
  let providers: { id: string; health: { state: string; checkedAt: string | null } }[] = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    providers = await json('/admin/providers', admin);
    if (
      providers.find((p) => p.id === providerId)?.health.state === 'ok' &&
      providers.find((p) => p.id === badId)?.health.state === 'error'
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(providers.find((p) => p.id === providerId)?.health.state, 'ok');
  assert.equal(providers.find((p) => p.id === badId)?.health.state, 'error');
  assert.ok(providers.find((p) => p.id === badId)?.health.checkedAt);
  assert.equal(mock.requests.length, 0);
  await json(`/admin/providers/${badId}`, admin, 'DELETE');
});
test('discovery is not authorization; whitelist and per-user grants govern access', async () => {
  const found = await json(`/admin/providers/${providerId}/discover`, admin, 'POST');
  assert.ok(found.models.includes('test-vision'));
  assert.deepEqual(await json('/models', admin), []);
  modelId = (
    await json('/admin/models', admin, 'POST', {
      providerId,
      name: 'test-vision',
      label: 'Vision Test',
      vision: true,
    })
  ).id;
  assert.equal((await json('/models', admin)).length, 1);
  assert.deepEqual(await json('/models', alice), []);
  conversationId = (await json('/conversations', alice, 'POST')).id;
  assert.equal(
    (
      await request(`/conversations/${conversationId}/messages`, alice, 'POST', {
        modelId,
        content: 'blocked',
      })
    ).status,
    403,
  );
  await json(`/admin/models/${modelId}`, admin, 'PATCH', {
    label: 'Vision Test',
    enabled: true,
    vision: true,
    userIds: [aliceId],
  });
  assert.equal((await json('/models', alice)).length, 1);
  assert.deepEqual(await json('/models', bob), []);
});
test('stream text/images, retain history, record actual tokens and isolate conversations', async () => {
  const stream = await submitStream(conversationId, alice, {
    modelId,
    content: '描述图片',
    images: [{ name: 'one.png', data: imageData }],
  });
  assert.equal(stream.status, 200);
  const text = await stream.text();
  assert.ok(text.includes('delta'));
  assert.ok(text.includes('done'));
  assert.ok(text.includes('你好'));
  const history = await json(`/conversations/${conversationId}`, alice);
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[1].status, 'complete');
  assert.ok(
    Number.isSafeInteger(history.messages[1].durationMs) && history.messages[1].durationMs > 0,
  );
  assert.equal(history.messages[0].durationMs, null);
  const done = text
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)))
    .find((event) => event.type === 'done');
  assert.equal(done.message.durationMs, history.messages[1].durationMs);
  assert.deepEqual(history.messages[1].usage, { input: 23, output: 42, total: 65 });
  assert.ok(text.includes('"usage":{"input":23,"output":42,"total":65}'));
  const upstream = mock.requests.at(-1) as { input: { content: { type: string }[] }[] };
  assert.equal(upstream.input.at(-1)!.content[1].type, 'input_image');
  for (const cookie of [bob, admin]) {
    assert.equal((await request(`/conversations/${conversationId}`, cookie)).status, 404);
    assert.equal((await request(`/conversations/${conversationId}`, cookie, 'DELETE')).status, 404);
  }
  const usage = await json('/usage', alice);
  assert.equal(usage.totals.total, 65);
  assert.equal(usage.rows[0].inputTokens, 23);
  assert.equal((await json(`/usage?userId=${aliceId}`, bob)).totals.total, 0);
  assert.equal((await json('/usage', admin)).totals.total, 65);
  assert.equal(
    (
      await request(`/conversations/${conversationId}/messages`, alice, 'POST', {
        modelId,
        content: 'bad image',
        images: [{ name: 'x.png', data: 'data:image/png;base64,YWJj' }],
      })
    ).status,
    400,
  );
});
test('model disabling revokes access at the API boundary', async () => {
  await json(`/admin/models/${modelId}`, admin, 'PATCH', {
    label: 'Vision Test',
    enabled: false,
    vision: true,
    userIds: [aliceId],
  });
  assert.deepEqual(await json('/models', alice), []);
  assert.equal(
    (
      await request(`/conversations/${conversationId}/messages`, alice, 'POST', {
        modelId,
        content: 'blocked now',
      })
    ).status,
    403,
  );
  await json(`/admin/models/${modelId}`, admin, 'PATCH', {
    label: 'Vision Test',
    enabled: true,
    vision: true,
    userIds: [aliceId],
  });
});
test('optional feature disposal removes routes and preserves private data', async () => {
  const prompt = await json('/prompts', alice, 'POST', {
    title: 'Test',
    content: 'My private prompt',
  });
  assert.deepEqual(await json('/prompts', bob), []);
  assert.equal(
    (await request('/features/prompts', alice, 'PATCH', { enabled: false })).status,
    403,
  );
  assert.equal((await request('/features/chat', admin, 'PATCH', { enabled: false })).status, 400);
  await json('/features/prompts', admin, 'PATCH', { enabled: false });
  assert.equal((await request('/prompts', alice)).status, 404);
  await json('/features/prompts', admin, 'PATCH', { enabled: true });
  assert.equal((await json('/prompts', alice))[0].id, prompt.id);
});
test('stopping a stream retains partial output, records missing usage honestly and releases the request lock', async () => {
  const slow = (
    await json('/admin/models', admin, 'POST', { providerId, name: 'slow', label: 'Slow' })
  ).id;
  const convo = (await json('/conversations', admin, 'POST')).id;
  const stream = await submitStream(convo, admin, {
    modelId: slow,
    content: 'slow',
  });
  const reader = stream.body!.getReader();
  let firstText = '';
  while (!firstText.includes('delta'))
    firstText += new TextDecoder().decode((await reader.read()).value);
  assert.equal(
    (
      await request(`/conversations/${convo}/messages`, admin, 'POST', {
        modelId: slow,
        content: 'overlap',
      })
    ).status,
    409,
  );
  await json(`/conversations/${convo}/stop`, admin, 'POST');
  while (!(await reader.read()).done) {
    /* drain */
  }
  const saved = await json(`/conversations/${convo}`, admin);
  assert.equal(saved.messages[1].status, 'cancelled');
  assert.ok(Number.isSafeInteger(saved.messages[1].durationMs) && saved.messages[1].durationMs > 0);
  assert.ok(saved.messages[1].content.length);
  const usage = await json('/usage', admin);
  assert.equal(usage.totals.unreported, 1);
});
test('missing usage, truncated SSE and provider failures are represented accurately', async () => {
  for (const name of ['no-usage', 'broken', 'upstream-error']) {
    const id = (await json('/admin/models', admin, 'POST', { providerId, name, label: name })).id;
    const convo = (await json('/conversations', admin, 'POST')).id;
    const response = await submitStream(convo, admin, {
      modelId: id,
      content: name,
    });
    const stream = await response.text();
    assert.ok(!stream.includes('sensitive upstream details'));
    const saved = await json(`/conversations/${convo}`, admin);
    assert.equal(saved.messages[1].status, name === 'no-usage' ? 'complete' : 'error');
    assert.ok(
      Number.isSafeInteger(saved.messages[1].durationMs) && saved.messages[1].durationMs >= 0,
    );
    assert.equal(saved.messages[1].usage, null);
  }
  const usage = await json('/usage', admin);
  assert.equal(usage.totals.total, 65);
  assert.equal(usage.totals.unreported, 4);
});
test('disabling a user immediately invalidates existing sessions', async () => {
  await json(`/admin/users/${aliceId}`, admin, 'PATCH', { active: false });
  assert.equal((await request('/models', alice)).status, 401);
  assert.equal(
    (await request('/auth/login', undefined, 'POST', { email: 'alice@example.test', password }))
      .status,
    401,
  );
});
test('data and plugin state survive app restart', async () => {
  const registration = '/admin/registration';
  assert.equal((await request(registration, undefined, 'PATCH', { enabled: false })).status, 401);
  assert.equal((await request(registration, bob, 'PATCH', { enabled: false })).status, 403);
  assert.equal((await request(registration, admin, 'PATCH', { enabled: 'false' })).status, 400);
  assert.equal(
    (await json(registration, admin, 'PATCH', { enabled: false })).registrationEnabled,
    false,
  );
  const timing = app.kernel.ctx.db.get<{ duration_ms: number }>(
    "SELECT duration_ms FROM messages WHERE conversation_id=? AND role='assistant'",
    conversationId,
  )!.duration_ms;
  await json('/features/prompts', admin, 'PATCH', { enabled: false });
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
  await app.kernel.stop();
  app = await createApp(config);
  server = createServer(app.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal(
    app.kernel.ctx.db.get<{ duration_ms: number }>(
      "SELECT duration_ms FROM messages WHERE conversation_id=? AND role='assistant'",
      conversationId,
    )!.duration_ms,
    timing,
  );
  assert.equal((await json('/admin/models', admin)).length, 5);
  assert.equal((await request('/prompts', admin)).status, 404);
  assert.equal((await json('/usage', admin)).totals.total, 65);
  assert.deepEqual(await json('/auth/status'), { needsSetup: false, registrationEnabled: false });
  const input = { email: 'invite@example.test', displayName: '邀请用户', password: ' ' };
  assert.equal((await request('/auth/register', undefined, 'POST', input)).status, 403);
  assert.equal(
    (await request('/admin/users', admin, 'POST', { ...input, role: 'user' })).status,
    201,
  );
  assert.equal((await request('/auth/login', undefined, 'POST', input)).status, 200);
  assert.equal(
    (await json(registration, admin, 'PATCH', { enabled: true })).registrationEnabled,
    true,
  );
});
test('public registration cannot elevate roles, emails are unique, and preferences remain private', async () => {
  assert.equal((await json('/auth/status')).needsSetup, false);
  const registered = await request('/auth/register', undefined, 'POST', {
    email: 'new-member@example.test',
    displayName: 'New',
    password,
    role: 'admin',
  });
  assert.equal(registered.status, 201);
  assert.equal((await registered.json()).user.role, 'user');
  const member = registered.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await request('/admin/providers', member)).status, 403);
  assert.equal(
    (
      await request('/auth/register', undefined, 'POST', {
        email: 'NEW-MEMBER@example.test',
        displayName: 'New',
        password,
      })
    ).status,
    409,
  );
  assert.equal((await request('/preferences')).status, 401);
  assert.deepEqual(await json('/preferences', member), {
    theme: 'system',
    assistantIcon: null,
    accentColor: 'sage',
    colorPattern: 'natural',
  });
  await json('/preferences', member, 'PATCH', { theme: 'dark', assistantIcon: imageData });
  assert.deepEqual(await json('/preferences', member), {
    theme: 'dark',
    assistantIcon: imageData,
    accentColor: 'sage',
    colorPattern: 'natural',
  });
  for (const accent of accentColors) {
    const value = {
      theme: 'dark',
      assistantIcon: imageData,
      accentColor: accent.id,
      colorPattern: accent.group,
    };
    const legacyInput = { theme: 'dark', assistantIcon: imageData, accentColor: accent.id };
    assert.deepEqual(await json('/preferences', member, 'PATCH', legacyInput), value);
    assert.deepEqual(await json('/preferences', member), value);
  }
  // Older clients updating the theme must preserve the chosen accent.
  await json('/preferences', member, 'PATCH', { theme: 'light', assistantIcon: imageData });
  assert.equal((await json('/preferences', member)).accentColor, 'soft-pink');
  assert.equal(
    (
      await request('/preferences', member, 'PATCH', {
        theme: 'dark',
        assistantIcon: null,
        accentColor: 'url(evil)',
      })
    ).status,
    400,
  );
  assert.deepEqual(await json('/preferences', admin), {
    theme: 'system',
    assistantIcon: null,
    accentColor: 'sage',
    colorPattern: 'natural',
  });
  assert.equal(
    (
      await request('/preferences', member, 'PATCH', {
        theme: 'light',
        assistantIcon: 'data:image/svg+xml;base64,PHN2Zz4=',
      })
    ).status,
    400,
  );
});
test('pattern and component colors validate inputs and enforce ownership', async () => {
  const before = await json('/preferences', admin);
  for (const colorPattern of ['classic', 'natural']) {
    const result = await json('/preferences', admin, 'PATCH', { ...before, colorPattern });
    assert.equal(result.colorPattern, colorPattern);
    assert.equal((await json('/preferences', admin)).colorPattern, colorPattern);
  }
  assert.equal(
    (await request('/preferences', admin, 'PATCH', { ...before, colorPattern: 'unknown' })).status,
    400,
  );
  await json('/features/prompts', admin, 'PATCH', { enabled: true });
  const chat = await json('/conversations', admin, 'POST');
  const card = await json('/prompts', admin, 'POST', { title: 'Colored card', content: 'Content' });
  for (const value of [6, 8, null]) {
    await json(`/conversations/${chat.id}`, admin, 'PATCH', { colorSlot: value });
    await json(`/prompts/${card.id}/color`, admin, 'PATCH', { colorSlot: value });
    assert.equal(
      (await json('/conversations', admin)).find((item: { id: string }) => item.id === chat.id)
        .colorSlot,
      value,
    );
    assert.equal(
      (await json('/prompts', admin)).find((item: { id: string }) => item.id === card.id).colorSlot,
      value,
    );
  }
  for (const value of [-1, 64, 1.5, 'red']) {
    assert.equal(
      (await request(`/conversations/${chat.id}`, admin, 'PATCH', { colorSlot: value })).status,
      400,
    );
    assert.equal(
      (await request(`/prompts/${card.id}/color`, admin, 'PATCH', { colorSlot: value })).status,
      400,
    );
  }
  for (const path of [`/conversations/${chat.id}`, `/prompts/${card.id}/color`]) {
    assert.equal((await request(path, bob, 'PATCH', { colorSlot: 2 })).status, 404);
    assert.equal((await request(path, undefined, 'PATCH', { colorSlot: 2 })).status, 401);
  }
  await json(`/conversations/${chat.id}`, admin, 'PATCH', { title: 'Renamed', colorSlot: 6 });
  assert.equal(
    (await json('/conversations', admin)).find((item: { id: string }) => item.id === chat.id).title,
    'Renamed',
  );
  await json('/features/prompts', admin, 'PATCH', { enabled: false });
});

test('personal avatars persist, validate raster uploads and only update the signed-in user', async () => {
  const owner = (await json('/auth/me', admin)).user;
  assert.equal(
    (await request('/auth/avatar', undefined, 'PATCH', { avatar: imageData })).status,
    401,
  );
  for (const avatar of [
    'https://example.com/a.png',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,AAAA',
    imageData + 'A'.repeat(710_000),
  ])
    assert.equal((await request('/auth/avatar', admin, 'PATCH', { avatar })).status, 400);
  assert.equal(
    (await request('/auth/avatar', bob, 'PATCH', { avatar: imageData, userId: owner.id })).status,
    400,
  );
  const saved = await json('/auth/avatar', bob, 'PATCH', { avatar: imageData });
  assert.equal(saved.user.avatar, imageData);
  assert.equal((await json('/auth/me', bob)).user.avatar, imageData);
  assert.equal((await json('/auth/me', admin)).user.avatar, owner.avatar);
  const signedIn = await login('bob');
  assert.equal((await json('/auth/me', signedIn)).user.avatar, imageData);
  await json('/auth/avatar', signedIn, 'PATCH', { avatar: null });
  assert.equal((await json('/auth/me', bob)).user.avatar, null);
});
test('draft discovery does not save configuration; model testing measures streaming with saved credentials', async () => {
  const draft = { id: providerId, baseUrl: mock.url, apiMode: 'anthropic-messages' };
  const beforeDiscovery = (await json('/usage', admin)).totals.requests;
  assert.equal((await request('/admin/providers/discover', bob, 'POST', draft)).status, 403);
  const discovery = await json('/admin/providers/discover', admin, 'POST', draft);
  assert.deepEqual(discovery.models, ['test-vision', 'test-text']);
  assert.equal((await json('/usage', admin)).totals.requests, beforeDiscovery);
  assert.equal((await json('/admin/providers', admin))[0].apiMode, 'responses');
  await json(`/admin/providers/${providerId}`, admin, 'PATCH', {
    name: 'Local test',
    baseUrl: mock.url,
    apiMode: 'responses',
  });
  assert.equal((await json('/admin/providers', admin))[0].hasKey, true);
  assert.equal((await request(`/admin/models/${modelId}/test`, bob, 'POST')).status, 403);
  assert.equal((await request(`/admin/models/${modelId}/test`, undefined, 'POST')).status, 401);
  assert.equal((await request(`/admin/models/${randomUUID()}/test`, admin, 'POST')).status, 404);
  assert.equal(
    (await request(`/admin/models/${modelId}/test`, admin, 'POST', { baseUrl: mock.url })).status,
    400,
  );
  const result = await json(`/admin/models/${modelId}/test`, admin, 'POST', {
    reasoningEffort: 'low',
  });
  assert.equal(result.ok, true);
  assert.equal(result.apiMode, 'responses');
  assert.equal(result.model, 'test-vision');
  assert.ok(result.firstTextMs !== null && result.firstTextMs <= result.latencyMs);
  assert.equal(result.textChunks, 3);
  assert.deepEqual(result.usage, { input: 23, output: 42, total: 65 });
  assert.equal((mock.requests.at(-1) as any).reasoning.effort, 'low');
  const convo = (await json('/conversations', admin, 'POST')).id;
  const response = await submitStream(convo, admin, {
    modelId,
    content: 'responses',
    reasoningEffort: 'xhigh',
  });
  await response.text();
  assert.equal((await json(`/conversations/${convo}`, admin)).messages[1].status, 'complete');
  assert.equal(
    (mock.requests.at(-1) as { reasoning: { effort: string } }).reasoning.effort,
    'xhigh',
  );
  const usage = await json('/usage', admin);
  assert.equal(usage.totals.total, 195);
  assert.equal(
    usage.activity.reduce((sum: number, row: { total: number }) => sum + row.total, 0),
    195,
  );
  assert.deepEqual((await json('/usage', bob)).activity, []);
});

test('passwords accept short, Unicode and long values without composition rules, including login and changes', async () => {
  for (const [index, password] of ['1', ' 中文 🙂 ', 'a'.repeat(600)].entries()) {
    const username = `free-password-${index}`;
    const registered = await request('/auth/register', undefined, 'POST', {
      email: `${username}@example.test`,
      displayName: 'Member',
      password,
    });
    assert.equal(registered.status, 201);
    const user = (await registered.json()).user;
    assert.equal(user.role, 'user');
    const login = await request('/auth/login', undefined, 'POST', {
      email: `${username}@example.test`,
      password,
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    await json('/auth/me', cookie, 'PATCH', {
      displayName: 'Member',
      currentPassword: password,
      newPassword: '短',
    });
    const changed = await request('/auth/login', undefined, 'POST', {
      email: `${username}@example.test`,
      password: '短',
    });
    assert.equal(changed.status, 200);
  }
});

test('all protocols continue after all viewers disconnect, resume snapshots, deduplicate submits and isolate subscribers', async () => {
  const slow = (await json('/admin/models', admin)).find(
    (model: { name: string }) => model.name === 'slow',
  ).id;
  for (const apiMode of ['responses', 'anthropic-messages']) {
    await json(`/admin/providers/${providerId}`, admin, 'PATCH', {
      name: 'Local test',
      baseUrl: mock.url,
      apiMode,
    });
    const convo = (await json('/conversations', admin, 'POST')).id;
    const input = { modelId: slow, content: 'continue offline', requestId: randomUUID() };
    const before = mock.requests.length;
    const accepted = await request(`/conversations/${convo}/messages`, admin, 'POST', input);
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).messageId, input.requestId);
    const abort = new AbortController();
    const viewer = await fetch(`${url}/api/conversations/${convo}/events`, {
      headers: { cookie: admin },
      signal: abort.signal,
    });
    assert.match(viewer.headers.get('content-type')!, /text\/event-stream/);
    const reader = viewer.body!.getReader();
    let received = '';
    while (!received.includes('delta'))
      received += new TextDecoder().decode((await reader.read()).value);
    abort.abort();
    await reader.cancel().catch(() => {});
    assert.equal((await json(`/conversations/${convo}`, admin)).messages[1].status, 'streaming');
    assert.equal((await request(`/conversations/${convo}/events`, bob)).status, 404);
    assert.equal((await request(`/conversations/${convo}/stop`, bob, 'POST')).status, 404);
    assert.equal(
      (await request(`/conversations/${convo}/messages`, admin, 'POST', input)).status,
      202,
    );
    const resumed = await (await request(`/conversations/${convo}/events`, admin)).text();
    assert.ok(resumed.includes('snapshot') && resumed.includes('done'));
    const saved = (await json(`/conversations/${convo}`, admin)).messages;
    assert.equal(saved.length, 2);
    assert.equal(saved[1].status, 'complete');
    assert.ok(
      saved[1].durationMs >= 3500,
      'timing includes generation while the browser is disconnected',
    );
    assert.equal(saved[1].content, '慢速回复 '.repeat(50));
    assert.deepEqual(saved[1].usage, { input: 23, output: 42, total: 65 });
    assert.equal(mock.requests.length, before + 1);
    assert.equal(
      (await request(`/conversations/${convo}/messages`, admin, 'POST', input)).status,
      202,
    );
    assert.equal(mock.requests.length, before + 1);
    assert.equal(
      (await json(`/conversations/${convo}`, admin)).messages[1].durationMs,
      saved[1].durationMs,
    );
    assert.equal(
      (await json('/usage', admin)).rows.filter((row: { id: string }) => row.id === input.requestId)
        .length,
      1,
    );
  }
});

test('private conversation groups validate ownership and preserve messages when removed', async () => {
  const group = await json('/conversation-groups', bob, 'POST', {
    name: '  研究笔记  ',
    icon: '👩🏽‍💻',
    colorSlot: 6,
  });
  assert.equal(group.name, '研究笔记');
  const otherGroup = await json('/conversation-groups', admin, 'POST', { name: 'Private' });
  const chat = await json('/conversations', bob, 'POST', { groupId: group.id });
  app.kernel.ctx.db.run(
    "INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user','Keep this message',?)",
    randomUUID(),
    chat.id,
    new Date().toISOString(),
  );
  assert.equal(
    (await json('/conversation-groups', admin)).some((g: { id: string }) => g.id === group.id),
    false,
  );
  assert.equal((await request('/conversation-groups')).status, 401);
  assert.equal(
    (await request('/conversation-groups', undefined, 'POST', { name: 'No' })).status,
    401,
  );
  for (const method of ['PATCH', 'DELETE']) {
    assert.equal(
      (await request(`/conversation-groups/${group.id}`, admin, method, { name: 'No' })).status,
      404,
    );
    assert.equal(
      (await request(`/conversation-groups/${group.id}`, undefined, method, { name: 'No' })).status,
      401,
    );
  }
  assert.equal((await request('/conversations', admin, 'POST', { groupId: group.id })).status, 404);
  assert.equal(
    (await request(`/conversations/${chat.id}`, admin, 'PATCH', { groupId: otherGroup.id })).status,
    404,
  );
  assert.equal(
    (
      await request(`/conversations/${chat.id}`, bob, 'PATCH', {
        title: 'Do not save',
        groupId: otherGroup.id,
      })
    ).status,
    404,
  );
  let saved = (await json('/conversations', bob)).find((c: { id: string }) => c.id === chat.id);
  assert.equal(saved.title, '新对话');
  assert.equal(saved.groupId, group.id);
  for (const body of [
    { name: '' },
    { name: 'a'.repeat(61) },
    { icon: 'ab' },
    { icon: '💡💡' },
    { icon: '<script>' },
    { colorSlot: 64 },
    { colorSlot: -1 },
    { colorSlot: 0.5 },
  ])
    assert.equal(
      (await request(`/conversation-groups/${group.id}`, bob, 'PATCH', body)).status,
      400,
    );
  for (const icon of ['🇨🇳', '1️⃣', '👨‍👩‍👧‍👦', 'code'])
    await json(`/conversation-groups/${group.id}`, bob, 'PATCH', { icon });
  await json(`/conversation-groups/${group.id}`, bob, 'PATCH', {
    name: '重命名',
    icon: '🌱',
    colorSlot: null,
  });
  assert.deepEqual(
    (await json('/conversation-groups', bob)).find((g: { id: string }) => g.id === group.id),
    { id: group.id, name: '重命名', icon: '🌱', colorSlot: null },
  );
  await json(`/conversations/${chat.id}`, bob, 'PATCH', { groupId: null });
  saved = (await json('/conversations', bob)).find((c: { id: string }) => c.id === chat.id);
  assert.equal(saved.groupId, null);
  await json(`/conversations/${chat.id}`, bob, 'PATCH', { groupId: group.id });
  await json(`/conversation-groups/${group.id}`, bob, 'DELETE');
  saved = (await json('/conversations', bob)).find((c: { id: string }) => c.id === chat.id);
  assert.equal(saved.groupId, null);
  assert.equal(
    (await json(`/conversations/${chat.id}`, bob)).messages[0].content,
    'Keep this message',
  );
  assert.equal((await request('/conversations', bob, 'POST', { groupId: group.id })).status, 404);
});

test('latest question can be edited and failed reply regenerated without duplicating the question', async () => {
  await json(`/admin/providers/${providerId}`, admin, 'PATCH', {
    name: 'Local test',
    baseUrl: mock.url,
    apiMode: 'responses',
  });
  const broken = app.kernel.ctx.db.get<{ id: string }>(
    "SELECT id FROM models WHERE provider_id=? AND name='broken'",
    providerId,
  )!.id;
  const convo = (await json('/conversations', admin, 'POST')).id;
  const first = await submitStream(convo, admin, { modelId: broken, content: 'first question' });
  await first.text();
  let saved = await json(`/conversations/${convo}`, admin);
  assert.equal(saved.messages[1].status, 'error');
  assert.match(saved.messages[1].error, /连接提前结束/);
  assert.equal((await request(`/conversations/${convo}`, bob)).status, 404);
  const originalUser = saved.messages[0].id;
  const priorAssistant = saved.messages[1].id;
  const retry = await submitStream(convo, admin, {
    modelId,
    content: 'first question',
    replaceLastMessageId: originalUser,
    requestId: randomUUID(),
  });
  await retry.text();
  saved = await json(`/conversations/${convo}`, admin);
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.messages[0].id, originalUser);
  assert.equal(saved.messages[1].status, 'complete');
  assert.notEqual(saved.messages[1].id, priorAssistant);
  const editRequestId = randomUUID();
  const edit = await submitStream(convo, admin, {
    modelId,
    content: 'revised question',
    replaceLastMessageId: originalUser,
    requestId: editRequestId,
  });
  await edit.text();
  const duplicate = await request(`/conversations/${convo}/messages`, admin, 'POST', {
    modelId,
    content: 'revised question',
    replaceLastMessageId: originalUser,
    requestId: editRequestId,
  });
  assert.equal(duplicate.status, 202);
  const collision = await request(`/conversations/${convo}/messages`, admin, 'POST', {
    modelId,
    content: 'different question',
    replaceLastMessageId: originalUser,
    requestId: editRequestId,
  });
  assert.equal(collision.status, 202);
  assert.deepEqual(await collision.json(), {
    messageId: editRequestId,
    replayedWithDifferentContent: true,
  });
  saved = await json(`/conversations/${convo}`, admin);
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.messages[0].content, 'revised question');
  assert.equal(saved.messages[1].status, 'complete');
  assert.equal(
    (
      await request(`/conversations/${convo}/messages`, admin, 'POST', {
        modelId,
        content: 'bad replacement',
        replaceLastMessageId: randomUUID(),
      })
    ).status,
    409,
  );
});

test('read-only requests reject delivery, suppress commands and keep steering pending on stop', async () => {
  const { id: groupId } = await json('/conversation-groups', admin, 'POST', { name: 'Read only' });
  const { id } = await json('/conversations', admin, 'POST', { groupId });
  const base = '/conversations/' + id;
  const doc = await json(base + '/workspace/documents', admin, 'POST', {
    name: 'Private.md',
    content: 'Private draft',
  });
  const { id: tools } = await json('/admin/models', admin, 'POST', {
    providerId,
    name: 'harness-clarification',
    label: 'Read only',
    toolCalling: true,
  });
  const plan = {
    modelId: tools,
    requestId: randomUUID(),
    harnessMode: 'plan',
    content: '更新到项目',
  };
  const before = mock.requests.length;
  for (const invalid of [
    { ...plan, productionMode: 'required' },
    { ...plan, harnessMode: 'unsafe' },
  ]) {
    assert.equal((await request(base + '/messages', admin, 'POST', invalid)).status, 400);
  }
  assert.equal(mock.requests.length, before);
  await (await submitStream(id, admin, plan)).text();
  const first = (await json(base, admin)).messages.at(-1);
  assert.equal(first.harnessRun.mode, 'plan');
  assert.equal(first.status, 'complete');
  const outbound = mock.requests.at(-1) as { tools: { name: string }[]; input: unknown[] };
  assert.match(JSON.stringify(outbound.input), /Read-only planning/);
  assert.deepEqual(outbound.tools.map((t) => t.name).sort(), [
    'workspace_ask',
    'workspace_list',
    'workspace_read',
  ]);
  assert.equal(
    (await json(base + '/messages', admin, 'POST', { ...plan, harnessMode: 'execute' }))
      .replayedWithDifferentContent,
    true,
  );
  assert.equal(mock.requests.length, before + 1);
  const memory = async () =>
    (await json(base + '/workspace', admin)).documents.find(
      (d: { kind: string }) => d.kind === 'memory',
    );
  const version = (await memory()).version;
  await (
    await submitStream(id, admin, {
      modelId,
      content: '请记住：不能写入这条偏好',
      harnessMode: 'review',
    })
  ).text();
  assert.equal((await memory()).version, version);
  assert.match(JSON.stringify(mock.requests.at(-1)), /Read-only review/);
  const slow = (await json('/admin/models', admin)).find(
    (m: { name: string }) => m.name === 'slow',
  );
  const messageId = randomUUID();
  const stream = await submitStream(id, admin, {
    modelId: slow.id,
    requestId: messageId,
    content: '检查材料',
    harnessMode: 'review',
  });
  const reader = stream.body!.getReader();
  let text = '';
  while (!text.includes('"delta"')) {
    const part = await reader.read();
    assert(!part.done);
    text += new TextDecoder().decode(part.value);
  }
  const steering = { messageId, requestId: randomUUID(), content: '更新到项目' };
  assert.equal((await json(base + '/steer', admin, 'POST', steering)).receipt, undefined);
  await json(base + '/steer', admin, 'POST', steering);
  await json(base + '/stop', admin, 'POST');
  while (!(await reader.read()).done) {
    /* wait for the terminal snapshot */
  }
  const stopped = (await json(base, admin)).messages.at(-1);
  assert.equal(stopped.status, 'cancelled');
  assert.deepEqual(stopped.harnessRun.steering, [
    { id: steering.requestId, content: steering.content, applied: false },
  ]);
  assert.equal(
    app.kernel.ctx.db.get('SELECT 1 FROM harness_publications WHERE document_id=?', doc.id),
    undefined,
  );
});

test('kernel shutdown settles detached jobs before closing storage', async () => {
  const slow = (await json('/admin/models', admin)).find(
    (model: { name: string }) => model.name === 'slow',
  ).id;
  const convo = (await json('/conversations', admin, 'POST')).id;
  await json(`/conversations/${convo}/messages`, admin, 'POST', {
    modelId: slow,
    content: 'shutdown',
  });
  await app.kernel.stop();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(directory, 'kakam.sqlite'), { readOnly: true });
  assert.equal(
    db
      .prepare("SELECT status FROM messages WHERE conversation_id=? AND role='assistant'")
      .get(convo)!.status,
    'error',
  );
  db.close();
});
