import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, link, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/server/app';
import { readCodexConfig } from '../src/features/codex-web/config';
import type { CodexTurn, CodexHistory } from '../src/features/codex-web/types';
import { mockCodex } from './mock-codex';

const dir = await mkdtemp(join(tmpdir(), 'codex-test-'));
const mock = await mockCodex(dir);
const { state, config } = mock;
let app: Awaited<ReturnType<typeof createApp>>;
let server: ReturnType<typeof createServer>;
let url: string;
let admin = '',
  other = '',
  member = '';
const prefix = '/codex-web';
async function start() {
  app = await createApp({
    dataDir: join(dir, 'data'),
    secret: 'test-application-secret-for-codex-integration',
    host: '127.0.0.1',
    port: 0,
    trustProxy: 0,
    secureCookies: false,
    codexWeb: config,
  });
  server = createServer(app.app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
}
async function stop() {
  await app.kernel.stop();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
function request(
  path: string,
  body?: unknown,
  cookie = admin,
  method = body === undefined ? 'GET' : 'POST',
) {
  return fetch(url + path, {
    method,
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function json<T = any>(
  path: string,
  body?: unknown,
  cookie = admin,
  method?: string,
): Promise<T> {
  const response = await request(path, body, cookie, method);
  const data = await response.json();
  assert.ok(response.ok, path + ' ' + response.status + ' ' + JSON.stringify(data));
  return data as T;
}
async function register(email: string) {
  const res = await request('/auth/register', { email, displayName: 'test', password: 'pass' }, '');
  const user = app.kernel.ctx.db.get<{ id: string }>('SELECT id FROM users WHERE email=?', email)!;
  return { cookie: res.headers.get('set-cookie')!.split(';')[0], id: user.id };
}
before(async () => {
  await start();
  const owner = await register('owner@example.test');
  admin = owner.cookie;
  config.ownerId = owner.id;
  const second = await register('other@example.test');
  other = second.cookie;
  member = (await register('member@example.test')).cookie;
  app.kernel.ctx.db.run("UPDATE users SET role='admin' WHERE id=?", second.id);
});
after(async () => {
  await stop();
  await mock.close();
  await rm(dir, { recursive: true, force: true });
});

const create = () =>
  json<{ id: string; threadId: string }>(prefix + '/projects', { name: '测试项目' });
const submit = (threadId: string, prompt: string, requestId = randomUUID()) =>
  json<{ turn: CodexTurn; replayed: boolean }>(prefix + '/threads/' + threadId + '/turns', {
    requestId,
    prompt,
  });
async function waitFor(
  threadId: string,
  predicate: (turn: CodexTurn) => boolean = (turn) => turn.status !== 'running',
) {
  for (let i = 0; i < 120; i++) {
    const turn = (await json<CodexHistory>(prefix + '/threads/' + threadId)).turns.at(-1);
    if (turn && predicate(turn)) return turn;
    await delay(20);
  }
  throw new Error('Timed out waiting for Codex turn');
}
const toggle = (id: string, enabled: boolean) =>
  json('/features/' + id, { enabled }, admin, 'PATCH');

test('unconfigured installs leave existing features on and respect an explicit opt-out after configuration', async () => {
  const settings = {
    dataDir: join(dir, 'plain'),
    secret: 'isolated-installation-test-secret',
    host: '127.0.0.1',
    port: 0,
    trustProxy: 0,
    secureCookies: false,
  };
  const calls = state.requests.length;
  for (const codexWeb of [undefined, config]) {
    const { kernel } = await createApp({ ...settings, codexWeb });
    try {
      const enabled = (id: string) => kernel.manifests(true).find((f) => f.id === id)?.enabled;
      assert.equal(enabled('codex-web'), false);
      for (const id of ['chat', 'relay', 'llm-production']) assert.equal(enabled(id), true);
      if (!codexWeb) {
        await kernel.toggle('codex-web', true);
        assert.equal(enabled('codex-web'), true);
        await kernel.toggle('codex-web', false);
      }
    } finally {
      await kernel.stop();
    }
  }
  assert.equal(state.requests.length, calls);
});

test('only the designated administrator sees or controls the plugin, no secrets or external accounts reach the browser', async () => {
  assert(!readCodexConfig({}));
  const env = {
    CODEX_WEB_OWNER_ID: config.ownerId,
    CODEX_APP_SERVER_URL: config.url,
    CODEX_APP_SERVER_TOKEN: config.token,
  };
  assert(readCodexConfig(env));
  assert(
    !readCodexConfig({ ...env, DATA_DIR: '/var/data', CODEX_WEB_PROJECT_ROOT: '/var/data/inputs' }),
  );
  for (const url of [
    'ws://public.example/ws',
    'ws://codex-gateway/ws?token=bad',
    'https://codex-gateway/ws',
    'wss://user@host/ws',
  ])
    assert(!readCodexConfig({ ...env, CODEX_APP_SERVER_URL: url }));
  for (const cookie of [member, other]) {
    assert(
      !(await json('/features', undefined, cookie)).some(
        (f: { id: string }) => f.id === 'codex-web',
      ),
    );
    assert.equal((await request(prefix + '/status', undefined, cookie)).status, 403);
    assert.equal(
      (await request('/features/codex-web', { enabled: false }, cookie, 'PATCH')).status,
      403,
    );
  }
  assert.equal((await request(prefix + '/projects', undefined, '')).status, 401);
  assert.equal((await request(prefix + '/projects', { name: 'x', cwd: '/tmp' })).status, 400);
  assert.equal(
    (await request(prefix + '/projects', { name: 'x', userId: config.ownerId })).status,
    400,
  );
  const status = await json(prefix + '/status');
  assert.deepEqual(status, {
    configured: true,
    connected: true,
    plan: 'plus',
    models: [
      {
        id: 'mock-a',
        name: '模拟 A',
        isDefault: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
        defaultEffort: 'medium',
      },
      {
        id: 'mock-b',
        name: '模拟 B',
        isDefault: false,
        efforts: ['low', 'high'],
        defaultEffort: 'low',
      },
    ],
  });
  assert.equal(state.starts, 0);
});

test('one native thread per conversation, correct project cwd, idempotency, approved models and isolated history', async () => {
  const { id, threadId } = await create();
  const requestId = randomUUID();
  const start = await submit(threadId, '你好', requestId);
  const first = await waitFor(threadId);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.equal(first.response, '已处理 **你好**');
  assert.equal(first.model, 'mock-a');
  assert.equal((await submit(threadId, '你好', requestId)).replayed, true);
  assert.equal(
    (await request(prefix + '/threads/' + threadId + '/turns', { requestId, prompt: '篡改' }))
      .status,
    409,
  );
  assert.equal(
    (
      await request(prefix + '/threads/' + threadId + '/turns', {
        requestId: randomUUID(),
        prompt: 'x',
        threadId: 'remote',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(prefix + '/threads/' + threadId + '/turns', {
        requestId: randomUUID(),
        prompt: 'x',
        model: '../a',
      })
    ).status,
    400,
  );
  await json(prefix + '/threads/' + threadId + '/turns', {
    requestId: randomUUID(),
    prompt: '继续',
    model: 'mock-b',
  });
  assert.equal((await waitFor(threadId)).model, 'mock-b');
  assert.equal(state.starts, 2);
  assert.equal(state.threads.size, 1);
  assert.equal([...state.threads.values()][0], join(config.projectRoot, id));
  assert(state.requests.includes('thread/resume'));
  assert.equal((await json('/conversations')).length, 0);
  const file = await json(prefix + '/turns/' + start.turn.id + '/publish', {});
  assert.equal(file.projectId, id);
  assert.equal((await json(prefix + '/turns/' + start.turn.id + '/publish', {})).id, file.id);
  const { cardId } = await json(prefix + '/turns/' + first.id + '/relay', {});
  assert.equal((await json('/relay/' + cardId)).content, first.response);
});

test('a live reply survives SSE close, requires matching approvals, and explicitly stops without replay', async () => {
  const { id, threadId } = await create();
  const { turn } = await submit(threadId, '审批');
  const current = await waitFor(threadId, (t) => !!t.approval);
  const path = prefix + '/turns/' + turn.id;
  assert.equal((await request(path + '/events', undefined, other)).status, 403);
  const stream = await request(path + '/events');
  const reader = stream.body!.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /event: snapshot/);
  assert.match(chunk, /ls -l/);
  assert.doesNotMatch(chunk, /private reasoning|其他会话的消息/);
  await reader.cancel();
  assert.equal(
    (await request(path + '/approval', { approvalId: randomUUID(), accept: true })).status,
    409,
  );
  await json(path + '/approval', { approvalId: current.approval!.id, accept: false });
  assert.equal((await waitFor(threadId)).status, 'completed');
  assert.deepEqual(state.decisions, ['decline']);
  const waiting = await submit(threadId, '等待');
  await waitFor(threadId, (t) => t.response === '已处理');
  const next = await json(prefix + '/projects/' + id + '/threads', {});
  assert.equal(
    (
      await request(prefix + '/threads/' + next.threadId + '/turns', {
        requestId: randomUUID(),
        prompt: '两处写入',
      })
    ).status,
    409,
  );
  await json(prefix + '/turns/' + waiting.turn.id + '/stop', {});
  assert.equal((await waitFor(threadId)).status, 'interrupted');
  assert.equal(state.interrupts, 1);
});

test('API key login, incorrect directory and unsafe sandbox fail closed, lost connections never replay', async () => {
  const { threadId } = await create();
  const calls = state.starts;
  state.auth = 'apiKey';
  assert.equal((await json(prefix + '/status')).connected, false);
  await submit(threadId, '不要扣费');
  assert.match((await waitFor(threadId)).error!, /ChatGPT/);
  state.auth = 'chatgpt';
  for (const key of [
    'wrongDirectory',
    'wrongProvider',
    'invalidSandbox',
    'extraWriteAccess',
    'networkAccess',
  ] as const) {
    state[key] = true;
    await submit(threadId, '检查');
    assert.equal((await waitFor(threadId)).status, 'failed');
    state[key] = false;
  }
  assert.equal(state.starts, calls);
  await submit(threadId, '断线');
  assert.match((await waitFor(threadId)).error!, /未自动重发/);
  assert.equal(state.starts, calls + 1);
  await submit(threadId, '失败');
  assert.equal((await waitFor(threadId)).status, 'failed');
});

test('file approvals are single-use and limited to the displayed project change', async () => {
  const { threadId } = await create();
  await submit(threadId, '修改文件');
  const turn = await waitFor(threadId, (t) => !!t.approval);
  assert.equal(turn.approval!.detail, '修改 notes.md\n+ 记录');
  const endpoint = prefix + '/turns/' + turn.id + '/approval';
  const accept = { approvalId: turn.approval!.id, accept: true };
  await json(endpoint, accept);
  assert.equal((await waitFor(threadId)).status, 'completed');
  assert.equal(state.decisions.at(-1), 'accept');
  assert.equal((await request(endpoint, accept)).status, 409);
  await submit(threadId, '移动文件');
  const move = await waitFor(threadId, (t) => !!t.approval);
  assert.equal(move.approval!.detail, '修改 notes.md → new.md\n+ 记录');
  await json(prefix + '/turns/' + move.id + '/approval', {
    approvalId: move.approval!.id,
    accept: false,
  });
  assert.equal((await waitFor(threadId)).status, 'completed');
  for (const prompt of ['跨目录', '移动到外部']) {
    const count = state.decisions.length;
    await submit(threadId, prompt);
    assert.equal((await waitFor(threadId)).status, 'completed');
    assert.deepEqual(state.decisions.slice(count), ['decline']);
  }
});

test('reasoning and native review are applied on start and resume, replayed exactly and reset to defaults', async () => {
  const { threadId } = await create();
  const path = prefix + '/threads/' + threadId + '/turns';
  const body = {
    requestId: randomUUID(),
    prompt: '自动通过',
    model: 'mock-a',
    effort: 'persistent',
    approvalsReviewer: 'auto_review',
  };
  const calls = state.starts;
  const decisions = state.decisions.length;
  await json(path, body);
  const first = await waitFor(threadId);
  assert.equal(first.status, 'completed');
  assert.deepEqual(state.selections.slice(-2), [
    { method: 'thread/start', model: 'mock-a', approvalsReviewer: 'auto_review' },
    {
      method: 'turn/start',
      model: 'mock-a',
      effort: 'persistent',
      approvalsReviewer: 'auto_review',
    },
  ]);
  assert.equal(first.requestedEffort, 'persistent');
  assert.equal(first.effort, 'persistent');
  assert.equal(first.approvalsReviewer, 'auto_review');
  assert.deepEqual(first.activity.slice(-2), ['自动审批 · 命令正在审查', '自动审批 · 命令已通过']);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.equal((await json(path, body)).replayed, true);
  for (const option of [{ effort: 'low' }, { approvalsReviewer: 'user' }]) {
    assert.equal((await request(path, { ...body, ...option })).status, 409);
  }
  assert.equal(state.starts, calls + 1);
  for (const [prompt, outcome] of [
    ['自动拒绝', '已拒绝'],
    ['审批超时', '已超时'],
    ['审批中止', '已中止'],
  ]) {
    await json(path, { ...body, requestId: randomUUID(), prompt });
    const turn = await waitFor(threadId);
    assert.equal(turn.activity.at(-1), '自动审批 · 命令' + outcome);
    assert.equal(turn.approval, undefined);
  }
  assert.equal(state.decisions.length, decisions);
  await json(path, { ...body, requestId: randomUUID(), prompt: '策略覆盖', effort: 'high' });
  const effective = await waitFor(threadId);
  assert.equal(effective.requestedEffort, 'high');
  assert.equal(effective.effort, 'low');
  await submit(threadId, '恢复默认');
  const reset = await waitFor(threadId);
  assert.equal(reset.requestedEffort, null);
  assert.equal(reset.effort, 'medium');
  assert.equal(reset.approvalsReviewer, 'user');
  assert.deepEqual(state.selections.slice(-2), [
    { method: 'thread/resume', model: undefined, approvalsReviewer: 'user' },
    { method: 'turn/start', model: 'mock-a', effort: 'medium', approvalsReviewer: 'user' },
  ]);
});

test('invalid overrides, unsupported model efforts and reviewer mismatches never reach turn/start', async () => {
  const { threadId } = await create();
  const path = prefix + '/threads/' + threadId + '/turns';
  const calls = state.starts;
  for (const override of [
    { effort: 'none' },
    { effort: 'future' },
    { approvalPolicy: 'never' },
    { approvalsReviewer: 'always' },
    { sandbox: 'danger-full-access' },
  ]) {
    assert.equal(
      (await request(path, { requestId: randomUUID(), prompt: '拒绝覆盖', ...override })).status,
      400,
    );
  }
  for (const option of [
    { model: 'hidden' },
    { model: 'mock-b', effort: 'persistent' },
    { effort: 'minimal' },
  ]) {
    await json(path, { requestId: randomUUID(), prompt: '模型校验', ...option });
    assert.equal((await waitFor(threadId)).status, 'failed');
  }
  state.wrongReviewer = true;
  try {
    for (const approvalsReviewer of ['user', 'auto_review']) {
      await json(path, { requestId: randomUUID(), prompt: '审批校验', approvalsReviewer });
      assert.match((await waitFor(threadId)).error!, /审批方式/);
    }
  } finally {
    state.wrongReviewer = false;
  }
  assert.equal(state.starts, calls);
});

test('auto review never accepts a manual fallback and interrupts a changed approval mode', async () => {
  const { threadId } = await create();
  const send = (prompt: string) =>
    json(prefix + '/threads/' + threadId + '/turns', {
      requestId: randomUUID(),
      prompt,
      approvalsReviewer: 'auto_review',
    });
  const count = state.decisions.length;
  await send('审批');
  const turn = await waitFor(threadId, (t) => !!t.approval);
  assert.equal(turn.approval!.detail, 'ls -l');
  assert.equal(state.decisions.length, count);
  await json(prefix + '/turns/' + turn.id + '/approval', {
    approvalId: turn.approval!.id,
    accept: false,
  });
  assert.equal((await waitFor(threadId)).status, 'completed');
  assert.deepEqual(state.decisions.slice(count), ['decline']);
  await send('审批方式变化');
  const interrupted = await waitFor(threadId);
  assert.equal(interrupted.status, 'interrupted');
  assert.match(interrupted.activity.join(' '), /审批方式已变化/);
});

test('relay and artifacts copy real files in both directions, preserve permissions and lifetimes and unload independently', async () => {
  const a = await create();
  const b = await create();
  const base = prefix + '/projects/' + a.id;
  const card = await json('/relay', { title: '需求', content: '# 初稿' });
  const foreign = await json('/relay', { content: 'forbidden' }, other);
  assert.equal((await request(base + '/import-relay', { cardId: foreign.id })).status, 404);
  const input = await json(base + '/import-relay', { cardId: card.id });
  assert.match(input.path, /^inputs\/.+需求\.md$/);
  assert.equal(await readFile(join(config.projectRoot, a.id, input.path), 'utf8'), '# 初稿');
  await json('/relay/' + card.id, { content: '新稿' }, admin, 'PATCH');
  const file = await json(base + '/publish', { path: input.path });
  assert.equal(file.conversationId, null);
  assert.equal(file.expiresAt, null);
  assert.equal(file.spaceName, '测试项目');
  assert.equal(
    (await request('/llm-production/artifacts/' + file.id + '/download', undefined, other)).status,
    404,
  );
  assert.equal(
    (await request('/llm-production/artifacts?projectId=' + a.id, undefined, other)).status,
    404,
  );
  assert.equal(
    (await request('/llm-production/artifacts?projectId=' + a.id + '&groupId=' + randomUUID()))
      .status,
    400,
  );
  const copied = await json(prefix + '/projects/' + b.id + '/import-artifact', {
    artifactId: file.id,
  });
  assert.equal(await readFile(join(config.projectRoot, b.id, copied.path), 'utf8'), '# 初稿');
  const binary = Buffer.from([0, 1, 2, 255]);
  await writeFile(join(config.projectRoot, a.id, 'notes.bin'), binary);
  const out = await json(base + '/export-relay', { path: 'notes.bin' });
  const attachment = (await json('/relay/' + out.cardId)).attachments[0];
  const reimport = await json(base + '/import-relay', {
    cardId: out.cardId,
    attachmentId: attachment.id,
  });
  assert.deepEqual(await readFile(join(config.projectRoot, a.id, reimport.path)), binary);
  await toggle('relay', false);
  assert.equal((await request(base + '/import-relay', { cardId: card.id })).status, 404);
  assert.equal((await request(base + '/files')).status, 200);
  await toggle('relay', true);
  assert.equal((await request(base + '/import-relay', { cardId: card.id })).status, 201);
  app.kernel.ctx.db.run("UPDATE relay_cards SET expires_at='2000-01-01' WHERE id=?", card.id);
  assert.equal((await request(base + '/import-relay', { cardId: card.id })).status, 404);
  await json('/llm-production/preferences', { temporaryRetentionDays: 3 }, admin, 'PATCH');
  app.kernel.ctx.production.cleanup(Date.now() + 10 * 86400000);
  assert.equal(
    await (await request('/llm-production/artifacts/' + file.id + '/download')).text(),
    '# 初稿',
  );
  assert.equal((await json('/llm-production/artifacts?projectId=' + a.id)).artifacts.length, 1);
  assert.equal(
    (await json('/llm-production/spaces')).find((s: { id: string }) => s.id === a.id).kind,
    'project',
  );
  await json(base, { archived: true }, admin, 'PATCH');
  assert.equal((await request(base + '/import-artifact', { artifactId: file.id })).status, 409);
  await json(base, { archived: false, name: '恢复' }, admin, 'PATCH');
  assert.equal((await json('/llm-production/artifacts?projectId=' + a.id)).space.name, '恢复');
});

test('no traversal, hidden files, hard links, symlinks or cross-project reads', async () => {
  const { id } = await create();
  const path = join(config.projectRoot, id);
  const base = prefix + '/projects/' + id;
  await writeFile(join(dir, 'secret.txt'), 'outside');
  await symlink(join(dir, 'secret.txt'), join(path, 'symlink'));
  await symlink(dir, join(path, 'linked'));
  await link(join(dir, 'secret.txt'), join(path, 'hard'));
  await mkdir(join(path, 'nested'));
  await writeFile(join(path, 'nested', 'normal.txt'), 'inside');
  for (const bad of [
    '../secret.txt',
    '/secret.txt',
    '..\\secret.txt',
    '.env',
    'linked/secret.txt',
    'symlink',
    'hard',
    'inputs/../../secret.txt',
  ]) {
    const res = await request(base + '/publish', { path: bad });
    assert(res.status >= 400 && res.status < 500, bad);
    assert.doesNotMatch(await res.text(), /outside/);
  }
  const list = await json(base + '/files');
  assert.deepEqual(
    list.files.map((f: { name: string }) => f.name),
    ['inputs', 'nested'],
  );
  assert.equal(await (await request(base + '/download?path=nested%2Fnormal.txt')).text(), 'inside');
});

test('a failed response write ends the local run without blocking the next turn', async () => {
  const { threadId } = await create();
  const db = app.kernel.ctx.db.connection;
  db.exec(`CREATE TRIGGER fail_codex_response BEFORE UPDATE OF response ON codex_turns
    WHEN NEW.response <> OLD.response BEGIN SELECT RAISE(ABORT, 'test-only write failure'); END`);
  try {
    await submit(threadId, '模拟写入失败');
    const failed = await waitFor(threadId);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /未能保存/);
  } finally {
    db.exec('DROP TRIGGER fail_codex_response');
  }
  await submit(threadId, '继续工作');
  assert.equal((await waitFor(threadId)).status, 'completed');
});

test('plugin shutdown interrupts active turns and restart preserves projects without resending work', async () => {
  const { id, threadId } = await create();
  await submit(threadId, '等待');
  await waitFor(threadId, (t) => !!t.response);
  const calls = state.starts;
  await toggle('codex-web', false);
  assert.equal((await request(prefix + '/projects')).status, 404);
  assert.equal(
    (await request(prefix + '/projects/' + id + '/import-relay', { cardId: randomUUID() })).status,
    404,
  );
  await toggle('codex-web', true);
  assert.equal((await waitFor(threadId)).status, 'interrupted');
  await stop();
  await start();
  assert.equal((await waitFor(threadId)).status, 'interrupted');
  assert.equal(state.starts, calls);
  await submit(threadId, '重启后继续');
  assert.equal((await waitFor(threadId)).status, 'completed');
});

test('legacy Codex turns migrate once, retain their text and default to manual review', async () => {
  const { threadId } = await create();
  const requestId = randomUUID();
  await submit(threadId, '旧版对话', requestId);
  const first = await waitFor(threadId);
  const db = app.kernel.ctx.db.connection;
  db.exec(`ALTER TABLE codex_turns DROP COLUMN requested_effort;
    ALTER TABLE codex_turns DROP COLUMN effort;
    ALTER TABLE codex_turns DROP COLUMN approvals_reviewer;`);
  for (let i = 0; i < 2; i++) {
    await stop();
    await start();
    const legacy = await waitFor(threadId);
    assert.equal(legacy.id, first.id);
    assert.equal(legacy.response, first.response);
    assert.equal(legacy.requestedEffort, null);
    assert.equal(legacy.effort, null);
    assert.equal(legacy.approvalsReviewer, 'user');
    assert.equal((await submit(threadId, '旧版对话', requestId)).replayed, true);
  }
});
