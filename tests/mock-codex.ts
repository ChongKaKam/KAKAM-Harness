import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpath, mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import type { CodexConfig } from '../src/features/codex-web/config';

export async function mockCodex(dir: string) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/ws' });
  await once(server, 'listening');
  const projectRoot = join(await realpath(dir), 'projects');
  await mkdir(projectRoot);
  const config: CodexConfig = {
    ownerId: randomUUID(),
    projectRoot,
    token: randomUUID(),
    url: 'ws://127.0.0.1:' + (server.address() as { port: number }).port + '/ws',
  };
  const state = {
    auth: 'chatgpt',
    requests: [] as string[],
    threads: new Map<string, string>(),
    selections: [] as {
      method: string;
      approvalsReviewer: string;
      model?: string;
      effort?: string;
    }[],
    decisions: [] as string[],
    starts: 0,
    interrupts: 0,
    wrongDirectory: false,
    invalidSandbox: false,
    wrongProvider: false,
    wrongReviewer: false,
    extraWriteAccess: false,
    networkAccess: false,
  };
  server.on('connection', (client, req) => {
    if (req.headers.authorization !== 'Bearer ' + config.token) {
      client.close();
      return;
    }
    let threadId = '',
      cwd = '',
      reviewer = '',
      turnId = '',
      prompt = '';
    const send = (value: object) => {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(value));
    };
    const event = (method: string, params: object) =>
      send({ method, params: { threadId, turnId, ...params } });
    const finish = (status = 'completed') => {
      event('turn/completed', { turn: { id: turnId, status } });
    };
    const complete = async () => {
      if (prompt === '写入项目文件') await writeFile(join(cwd, '结果.md'), '# 项目结果\n');
      event('item/completed', {
        item: { type: 'agentMessage', id: 'answer', text: '已处理 **' + prompt + '**' },
      });
      finish();
    };
    client.on('message', async (bytes) => {
      const { method, id, params: p, result } = JSON.parse(bytes.toString());
      const reply = (result: object) => send({ id, result });
      if (!method) {
        if (id === 137) {
          state.decisions.push(result?.decision);
          await complete();
        }
        return;
      }
      state.requests.push(method);
      if (method === 'initialize') reply({ userAgent: 'mock' });
      if (method === 'account/read')
        reply({ account: { type: state.auth, email: 'redacted@example.test', planType: 'plus' } });
      if (method === 'model/list') {
        const efforts = p.cursor
          ? ['low', 'high']
          : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'high', 'future'];
        const entry = {
          model: p.cursor ? 'mock-b' : 'mock-a',
          displayName: p.cursor ? '模拟 B' : '模拟 A',
          isDefault: !p.cursor,
          defaultReasoningEffort: p.cursor ? 'low' : 'medium',
          supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
        };
        reply(
          p.cursor
            ? { data: [entry] }
            : { data: [entry, { model: 'hidden', hidden: true }], nextCursor: 'page2' },
        );
      }
      if (method === 'thread/start' || method === 'thread/resume') {
        if (
          dirname(p.cwd) !== projectRoot ||
          p.sandbox !== 'workspace-write' ||
          p.approvalPolicy !== 'on-request' ||
          !['user', 'auto_review'].includes(p.approvalsReviewer) ||
          p.config ||
          p.modelProvider ||
          (p.threadId && state.threads.get(p.threadId) !== p.cwd)
        ) {
          send({ id, error: { code: -32003, message: config.token } });
          return;
        }
        cwd = p.cwd;
        reviewer = p.approvalsReviewer;
        state.selections.push({ method, approvalsReviewer: reviewer, model: p.model });
        threadId = p.threadId || randomUUID();
        state.threads.set(threadId, cwd);
        reply({
          thread: { id: threadId, cwd, status: { type: 'idle' } },
          cwd: state.wrongDirectory ? dir : cwd,
          approvalPolicy: p.approvalPolicy,
          approvalsReviewer: state.wrongReviewer
            ? reviewer === 'user'
              ? 'auto_review'
              : 'user'
            : reviewer,
          sandbox: {
            writableRoots: state.extraWriteAccess ? [projectRoot] : [],
            networkAccess: state.networkAccess,
            type:
              p.sandbox === 'workspace-write' && !state.invalidSandbox
                ? 'workspaceWrite'
                : 'dangerFullAccess',
          },
          model: p.model || 'mock-a',
          modelProvider: state.wrongProvider ? 'fixture' : 'openai',
        });
      }
      if (method === 'turn/start') {
        if (
          p.threadId !== threadId ||
          p.cwd !== cwd ||
          p.approvalPolicy !== 'on-request' ||
          p.approvalsReviewer !== reviewer ||
          p.sandboxPolicy
        ) {
          client.close();
          return;
        }
        state.selections.push({
          method,
          approvalsReviewer: reviewer,
          model: p.model,
          effort: p.effort,
        });
        state.starts++;
        turnId = randomUUID();
        prompt = p.input[0].text;
        send({
          method: 'thread/settings/updated',
          params: {
            threadId,
            threadSettings: {
              model: p.model,
              effort: prompt === '策略覆盖' ? 'low' : p.effort,
              approvalsReviewer: prompt === '审批方式变化' ? 'user' : reviewer,
            },
          },
        });
        event('item/agentMessage/delta', { itemId: 'answer', delta: '已处理' });
        reply({ turn: { id: turnId, status: 'inProgress' } });
        event('item/agentMessage/delta', {
          itemId: 'foreign',
          delta: '其他会话的消息',
          threadId: 'foreign',
        });
        event('item/completed', {
          item: { type: 'reasoning', id: 'private', text: 'private reasoning' },
        });
        if (prompt === '等待' || prompt === '审批方式变化') return;
        if (reviewer === 'auto_review') {
          const status = new Map([
            ['自动通过', 'approved'],
            ['自动拒绝', 'denied'],
            ['审批超时', 'timedOut'],
            ['审批中止', 'aborted'],
          ]).get(prompt);
          if (status) {
            const action = { type: 'command', command: 'private command' };
            event('item/autoApprovalReview/started', { action, review: { status: 'inProgress' } });
            event('item/autoApprovalReview/completed', {
              action,
              review: { status, rationale: 'private rationale' },
            });
          }
        }
        if (prompt === '断线') {
          client.close();
          return;
        }
        if (prompt === '失败') {
          finish('failed');
          return;
        }
        if (['修改文件', '跨目录', '移动文件', '移动到外部'].includes(prompt)) {
          event('item/started', {
            item: {
              type: 'fileChange',
              id: 'patch',
              changes: [
                {
                  path: prompt === '跨目录' ? '../notes.md' : 'notes.md',
                  kind: {
                    type: 'update',
                    move_path:
                      prompt === '移动文件'
                        ? 'new.md'
                        : prompt === '移动到外部'
                          ? '../new.md'
                          : null,
                  },
                  diff: '+ 记录',
                },
              ],
            },
          });
          send({
            id: 137,
            method: 'item/fileChange/requestApproval',
            params: { threadId, turnId, itemId: 'patch' },
          });
          return;
        }
        if (prompt === '审批') {
          send({
            id: 137,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId,
              turnId,
              itemId: 'shell',
              command: 'ls -l',
              cwd,
              reason: '检查工作区',
              kind: 'command',
            },
          });
          return;
        }
        await complete();
      }
      if (method === 'turn/interrupt' && p.turnId === turnId && p.threadId === threadId) {
        state.interrupts++;
        reply({});
        finish('interrupted');
      }
    });
  });
  return {
    config,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}
