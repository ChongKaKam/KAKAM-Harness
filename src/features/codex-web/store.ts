import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import { HttpError } from '../../kernel/http';
import { ProjectFiles } from '../llm-production/project-files';
import type { CodexHistory, CodexProject, CodexThread, CodexTurn, CodexOptions } from './types';

interface StoredThread extends Omit<CodexThread, 'running'> {
  remoteId: string | null;
  archived: number;
}
type StoredTurn = Omit<CodexTurn, 'activity'> & { activity: string };
const requestFields = `id,thread_id AS threadId,prompt,requested_model AS requestedModel,
  requested_effort AS requestedEffort,approvals_reviewer AS approvalsReviewer`;
const fields =
  requestFields + ',response,model,effort,activity,status,error,created_at AS createdAt';
const now = () => new Date().toISOString();
const toTurn = (row: StoredTurn): CodexTurn => ({ ...row, activity: JSON.parse(row.activity) });

export class CodexStore {
  readonly files: ProjectFiles;
  constructor(
    private ctx: Context,
    root: string,
  ) {
    this.files = new ProjectFiles(root);
    ctx.db.run(
      "UPDATE codex_turns SET status='interrupted',error=? WHERE status='running'",
      '服务已重启，未自动重发。请先核对远端执行状态。',
    );
  }

  authorized(userId: string) {
    return !!this.ctx.db.get(
      "SELECT 1 FROM users WHERE id=? AND active=1 AND role='admin'",
      userId,
    );
  }

  projects(userId: string): CodexProject[] {
    const threads = this.ctx.db.all<CodexThread>(
      `SELECT t.id,t.project_id AS projectId,t.title,t.updated_at AS updatedAt,
        EXISTS(SELECT 1 FROM codex_turns r WHERE r.user_id=t.user_id AND r.thread_id=t.id AND r.status='running') AS running
        FROM codex_threads t WHERE t.user_id=? ORDER BY t.updated_at DESC,t.rowid DESC`,
      userId,
    );
    const index = new Map<string, CodexThread[]>();
    for (const t of threads) {
      const list = index.get(t.projectId) ?? [];
      list.push({ ...t, running: Boolean(t.running) });
      index.set(t.projectId, list);
    }
    return this.ctx.production
      .projects(userId)
      .map((project) => ({ ...project, threads: index.get(project.id) ?? [] }));
  }

  createProject(userId: string, name: string) {
    const id = randomUUID();
    this.files.create(id);
    return this.ctx.db.transaction(() => {
      this.ctx.db.run(
        'INSERT INTO production_projects(id,user_id,name,updated_at) VALUES(?,?,?,?)',
        id,
        userId,
        name,
        now(),
      );
      return { id, threadId: this.createThread(userId, id) };
    });
  }

  changeProject(userId: string, id: string, patch: { name?: string; archived?: boolean }) {
    const project = this.ctx.production.project(userId, id);
    if (patch.archived) this.assertIdle(userId, id);
    this.ctx.db.run(
      'UPDATE production_projects SET name=?,archived=?,updated_at=? WHERE user_id=? AND id=?',
      patch.name ?? project.name,
      Number(patch.archived ?? project.archived),
      now(),
      userId,
      id,
    );
  }

  project(userId: string, id: string, write = false) {
    const project = this.ctx.production.project(userId, id);
    if (write && project.archived) throw new HttpError(409, '请先恢复已归档的项目');
    return project;
  }

  private assertIdle(userId: string, projectId: string) {
    if (
      this.ctx.db.get(
        `SELECT 1 FROM codex_turns r JOIN codex_threads t ON t.id=r.thread_id AND t.user_id=r.user_id
      WHERE t.user_id=? AND t.project_id=? AND r.status='running'`,
        userId,
        projectId,
      )
    )
      throw new HttpError(409, '这个项目已有任务运行中，请先完成或停止该任务');
  }

  createThread(userId: string, projectId: string) {
    this.project(userId, projectId, true);
    const id = randomUUID();
    this.ctx.db.run(
      'INSERT INTO codex_threads(id,user_id,project_id,title,updated_at) VALUES(?,?,?,?,?)',
      id,
      userId,
      projectId,
      '新对话',
      now(),
    );
    return id;
  }

  thread(userId: string, id: string) {
    const thread = this.ctx.db.get<StoredThread>(
      `SELECT t.id,t.title,t.remote_id AS remoteId,t.project_id AS projectId,t.updated_at AS updatedAt,p.archived
       FROM codex_threads t JOIN production_projects p ON p.id=t.project_id AND p.user_id=t.user_id
       WHERE t.user_id=? AND t.id=?`,
      userId,
      id,
    );
    if (!thread) throw new HttpError(404, 'Codex 对话不存在');
    return thread;
  }

  bind(userId: string, id: string, remoteId: string) {
    const result = this.ctx.db.run(
      'UPDATE codex_threads SET remote_id=? WHERE user_id=? AND id=? AND remote_id IS NULL',
      remoteId,
      userId,
      id,
    );
    if (!result.changes) throw new HttpError(409, '对话已绑定其他会话');
  }

  history(userId: string, id: string, before?: string): CodexHistory {
    this.thread(userId, id);
    const rows = this.ctx.db.all<StoredTurn>(
      `SELECT ${fields} FROM codex_turns WHERE user_id=? AND thread_id=?
        ${before ? 'AND rowid<(SELECT rowid FROM codex_turns WHERE user_id=? AND thread_id=? AND id=?)' : ''}
       ORDER BY rowid DESC LIMIT 21`,
      userId,
      id,
      ...(before ? [userId, id, before] : []),
    );
    return { turns: rows.slice(0, 20).reverse().map(toTurn), hasMore: rows.length > 20 };
  }

  turn(userId: string, id: string) {
    const row = this.ctx.db.get<StoredTurn>(
      `SELECT ${fields} FROM codex_turns WHERE user_id=? AND id=?`,
      userId,
      id,
    );
    if (!row) throw new HttpError(404, '任务不存在');
    return toTurn(row);
  }

  begin(
    userId: string,
    threadId: string,
    requestId: string,
    prompt: string,
    { model, effort, approvalsReviewer }: CodexOptions,
    maxConcurrent: number,
  ) {
    const thread = this.thread(userId, threadId);
    const existing = this.ctx.db.get<
      Pick<
        CodexTurn,
        'id' | 'threadId' | 'prompt' | 'requestedModel' | 'requestedEffort' | 'approvalsReviewer'
      >
    >(
      `SELECT ${requestFields} FROM codex_turns WHERE user_id=? AND request_id=?`,
      userId,
      requestId,
    );
    if (existing) {
      if (
        existing.threadId !== threadId ||
        existing.prompt !== prompt ||
        existing.requestedModel !== (model ?? null) ||
        existing.requestedEffort !== (effort ?? null) ||
        existing.approvalsReviewer !== approvalsReviewer
      )
        throw new HttpError(409, '这个请求标识已用于不同内容');
      return { turn: this.turn(userId, existing.id), thread, replayed: true };
    }
    if (thread.archived) throw new HttpError(409, '请先恢复已归档的项目');
    this.assertIdle(userId, thread.projectId);
    if (
      this.ctx.db.get<{ n: number }>(
        "SELECT count(*) AS n FROM codex_turns WHERE user_id=? AND status='running'",
        userId,
      )!.n >= maxConcurrent
    )
      throw new HttpError(409, 'Codex 运行名额已满，请稍后再试');
    const id = randomUUID();
    const time = now();
    this.ctx.db.transaction(() => {
      this.ctx.db.run(
        `UPDATE codex_threads SET updated_at=?,
        title=CASE WHEN EXISTS(SELECT 1 FROM codex_turns WHERE user_id=? AND thread_id=?) THEN title ELSE ? END
        WHERE user_id=? AND id=?`,
        time,
        userId,
        threadId,
        Array.from(prompt.replace(/\s+/g, ' ')).slice(0, 48).join(''),
        userId,
        threadId,
      );
      this.ctx.db.run(
        'UPDATE production_projects SET updated_at=? WHERE user_id=? AND id=?',
        time,
        userId,
        thread.projectId,
      );
      this.ctx.db.run(
        `INSERT INTO codex_turns(id,user_id,thread_id,request_id,prompt,requested_model,model,requested_effort,approvals_reviewer,status,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,'running',?)`,
        id,
        userId,
        threadId,
        requestId,
        prompt,
        model ?? null,
        model ?? null,
        effort ?? null,
        approvalsReviewer,
        time,
      );
    });
    return { turn: this.turn(userId, id), thread, replayed: false };
  }

  checkpoint(userId: string, turn: CodexTurn) {
    this.ctx.db.run(
      `UPDATE codex_turns SET response=?,activity=?,model=?,effort=?,status=?,error=?
      WHERE id=? AND user_id=? AND thread_id=? AND status='running'`,
      turn.response,
      JSON.stringify(turn.activity),
      turn.model,
      turn.effort,
      turn.status,
      turn.error,
      turn.id,
      userId,
      turn.threadId,
    );
  }

  markFailed(userId: string, turnId: string, error: string) {
    this.ctx.db.run(
      "UPDATE codex_turns SET status='failed',error=? WHERE user_id=? AND id=? AND status='running'",
      error,
      userId,
      turnId,
    );
  }
}
