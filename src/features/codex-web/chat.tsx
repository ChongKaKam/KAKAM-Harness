import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  ArrowUp,
  Copy,
  FolderOpen,
  Inbox,
  Paperclip,
  RefreshCw,
  Square,
  SquareTerminal,
} from 'lucide-react';
import { api, post } from '../../client/api';
import { copyText } from '../../client/clipboard';
import { ErrorNote, Spinner } from '../../client/components';
import { useWorkspace } from '../../client/context';
import { Markdown } from '../../client/markdown';
import { CodexChoices, resolveModel, TurnChoices } from './choices';
import type {
  CodexConnection,
  CodexHistory,
  CodexOptions,
  CodexProject,
  CodexThread,
  CodexTurn,
} from './types';

export interface Draft {
  prompt: string;
  options?: CodexOptions;
  requestId?: string;
}

function Reply({ turn, relay, archived }: { turn: CodexTurn; relay: boolean; archived: boolean }) {
  const { notify } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = turn.status === 'running';
  const base = '/codex-web/turns/' + turn.id;
  async function action(kind: 'copy' | 'publish' | 'relay' | 'approval', accept?: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (kind === 'copy') {
        await copyText(turn.response);
        notify('已复制回复');
      } else if (kind === 'approval') {
        await post(base + '/approval', { approvalId: turn.approval!.id, accept });
      } else {
        await post(base + '/' + kind);
        if (kind === 'publish') window.dispatchEvent(new Event('drift:production-changed'));
        notify(kind === 'relay' ? '已发送到信息中转站' : '已将 Markdown 回复保存到项目产物');
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="cw-turn">
      <div className="cw-prompt">{turn.prompt}</div>
      <div className="cw-byline">
        <SquareTerminal size={18} />
        <strong>Codex</strong>
        <span>{turn.model}</span>
        <TurnChoices turn={turn} />
        <time dateTime={turn.createdAt}>
          {new Date(turn.createdAt).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </time>
      </div>
      {turn.activity.length > 0 && (
        <details className="cw-activity">
          <summary>
            {running ? turn.activity.at(-1) : '查看过程 · ' + turn.activity.length + ' 步'}
          </summary>
          <ol>
            {turn.activity.map((action, i) => (
              <li key={i}>{action}</li>
            ))}
          </ol>
        </details>
      )}
      {turn.response && <Markdown content={turn.response} streaming={running} />}
      {running && !turn.approval && (
        <p className="cw-progress" role="status">
          <span className="status-dot" />
          正在处理
        </p>
      )}
      {turn.approval && (
        <section className="cw-approval" aria-label="操作审批">
          <strong>请求批准{turn.approval.kind === 'command' ? '运行命令' : '修改文件'}</strong>
          <p>{turn.approval.reason}</p>
          <pre className="cw-preview">{turn.approval.detail}</pre>
          <p className="cw-hint">批准后本次操作可能超出项目沙箱，在共享 Codex 容器内执行。</p>
          <div className="cw-actions">
            <button className="button" disabled={busy} onClick={() => action('approval', false)}>
              拒绝
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => action('approval', true)}
            >
              仅批准本次
            </button>
          </div>
        </section>
      )}
      <ErrorNote text={turn.error ?? error} />
      {!running && turn.response && (
        <div className="cw-reply-actions">
          <button
            title="复制回复"
            aria-label="复制回复"
            disabled={busy}
            onClick={() => action('copy')}
          >
            <Copy size={15} />
          </button>
          {turn.status === 'completed' && !archived && (
            <>
              <button disabled={busy} onClick={() => action('publish')}>
                <FolderOpen size={15} />
                保存到产物
              </button>
              {relay && (
                <button disabled={busy} onClick={() => action('relay')}>
                  <Inbox size={15} />
                  发到中转站
                </button>
              )}
            </>
          )}
        </div>
      )}
    </article>
  );
}

export function CodexChat({
  thread,
  project,
  connection,
  draft,
  setDraft,
  input,
  relay,
  openImport,
  reload,
  refreshFiles,
  refresh,
}: {
  thread: CodexThread;
  project: CodexProject;
  connection?: CodexConnection;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  input: RefObject<HTMLTextAreaElement | null>;
  relay: boolean;
  openImport: () => void;
  reload: () => void;
  refreshFiles: () => void;
  refresh: () => void;
}) {
  const { navigate } = useWorkspace();
  const path = '/codex-web/threads/' + thread.id;
  const [history, setHistory] = useState<CodexHistory>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [offline, setOffline] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const pendingScroll = useRef<number | undefined>(undefined);
  const latest = history?.turns.at(-1);
  const options: CodexOptions = draft.options ?? {
    model: latest?.requestedModel ?? undefined,
    effort: latest?.requestedEffort ?? undefined,
    approvalsReviewer: latest?.approvalsReviewer ?? 'user',
  };
  const models = connection?.models ?? [];
  const selected = resolveModel(models, options.model);
  const stale =
    connection?.connected &&
    ((options.model && !selected) ||
      (options.effort && !selected?.efforts.includes(options.effort)));
  const active = latest?.status === 'running' ? latest.id : undefined;
  const runningElsewhere = project.threads.find((t) => t.running && t.id !== thread.id);
  const canSend =
    !busy &&
    !active &&
    !stale &&
    !runningElsewhere &&
    !!connection?.connected &&
    !!history &&
    !!draft.prompt.trim() &&
    !project.archived;
  const hooks = useRef({ reload, refreshFiles });
  hooks.current = { reload, refreshFiles };
  useEffect(() => {
    const abort = new AbortController();
    setError('');
    void api<CodexHistory>(path, { signal: abort.signal })
      .then((data) => {
        if (!abort.signal.aborted) setHistory(data);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [path, retry]);

  useEffect(() => {
    if (!active) return;
    const events = new EventSource('/api/codex-web/turns/' + active + '/events');
    const update = (event: MessageEvent) => {
      const value = JSON.parse(event.data) as CodexTurn;
      if (value.id !== active || value.threadId !== thread.id) return;
      setOffline(false);
      setHistory(
        (data) =>
          data && {
            ...data,
            turns: data.turns.map((t) =>
              t.id !== active
                ? t
                : event.type === 'append'
                  ? { ...value, prompt: t.prompt, response: t.response + value.response }
                  : value,
            ),
          },
      );
      if (value.status !== 'running') {
        events.close();
        hooks.current.reload();
        hooks.current.refreshFiles();
      }
    };
    events.addEventListener('snapshot', update);
    events.addEventListener('append', update);
    events.onerror = () => {
      setOffline(true);
      if (events.readyState === EventSource.CLOSED) {
        void api<CodexHistory>(path)
          .then(setHistory)
          .catch((e) => setError(e.message));
      }
    };
    return () => events.close();
  }, [active, thread.id, path]);

  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    if (pendingScroll.current !== undefined) {
      area.scrollTop += area.scrollHeight - pendingScroll.current;
      pendingScroll.current = undefined;
    } else if (follow.current) area.scrollTop = area.scrollHeight;
  }, [history]);

  async function older() {
    if (!history || loading) return;
    setLoading(true);
    try {
      const page = await api<CodexHistory>(path + '?before=' + history.turns[0].id);
      pendingScroll.current = scroller.current?.scrollHeight;
      setHistory(
        (data) => data && { hasMore: page.hasMore, turns: [...page.turns, ...data.turns] },
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  async function send() {
    if (!canSend) return;
    const requestId = draft.requestId ?? crypto.randomUUID();
    const prompt = draft.prompt.trim();
    setBusy(true);
    setError('');
    setDraft({ ...draft, options, requestId });
    try {
      const { turn } = await post<{ turn: CodexTurn }>(path + '/turns', {
        requestId,
        prompt,
        ...options,
      });
      follow.current = true;
      setHistory(
        (data) => data && { ...data, turns: [...data.turns.filter((t) => t.id !== turn.id), turn] },
      );
      setDraft({ prompt: '' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      reload();
      setBusy(false);
    }
  }
  async function stop() {
    if (!active || busy) return;
    setBusy(true);
    try {
      await post('/codex-web/turns/' + active + '/stop');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="cw-chat">
      <div
        className="cw-transcript"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
        }}
      >
        {!history && !error && <Spinner />}
        {history?.hasMore && (
          <button className="button soft" disabled={loading} onClick={older}>
            查看更早的对话
          </button>
        )}
        {history && !history.turns.length && (
          <div className="cw-welcome">
            <SquareTerminal size={36} strokeWidth={1.5} />
            <h2>{project.archived ? '项目已归档' : '这次要完成什么？'}</h2>
            <p>
              {project.archived
                ? '恢复项目后可以继续对话。'
                : '直接描述任务，或从中转站和产物空间选取资料。Codex 会在当前项目目录内工作。'}
            </p>
          </div>
        )}
        {history?.turns.map((turn) => (
          <Reply key={turn.id} turn={turn} relay={relay} archived={project.archived} />
        ))}
      </div>
      <div className="cw-controls">
        {error && (
          <div className="cw-actions">
            <ErrorNote text={error} />
            <button
              className="button"
              onClick={() => {
                setRetry((n) => n + 1);
                reload();
              }}
            >
              刷新对话
            </button>
          </div>
        )}
        {offline && active && (
          <p className="cw-hint" role="status">
            订阅已断开，正在重新连接。任务可能仍在执行。
          </p>
        )}
        {runningElsewhere && !active && (
          <div className="cw-actions" role="status">
            <span className="cw-hint">同一项目有任务运行中，完成后可发送。</span>
            <button
              className="button soft"
              onClick={() => navigate('codex-web', runningElsewhere.id)}
            >
              查看运行中的对话
            </button>
          </div>
        )}
        {!project.archived && !active && connection && !connection.connected && (
          <div className="cw-actions">
            <ErrorNote text={connection.error ?? '尚未连接 Codex'} />
            <button
              className="icon-button"
              title="重试连接"
              aria-label="重试连接"
              onClick={refresh}
            >
              <RefreshCw size={16} />
            </button>
          </div>
        )}
        {!project.archived && stale && (
          <ErrorNote text="所选模型或思考程度已不可用，请重新选择。" />
        )}
        {project.archived ? (
          <p className="cw-hint">已归档，可从「管理项目」恢复。</p>
        ) : (
          <div className="cw-composer">
            <textarea
              ref={input}
              aria-label="给 Codex 的消息"
              rows={3}
              placeholder="交给 Codex 处理…"
              maxLength={100000}
              value={draft.prompt}
              disabled={busy}
              onChange={(e) => setDraft({ prompt: e.target.value, options: draft.options })}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229 &&
                  (!window.matchMedia('(pointer: coarse)').matches || e.metaKey || e.ctrlKey)
                ) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="cw-composer-tools">
              <button
                className="icon-button"
                title="导入并引用资料"
                aria-label="导入并引用资料"
                onClick={openImport}
                disabled={busy}
              >
                <Paperclip size={19} />
              </button>
              <CodexChoices
                options={options}
                models={models}
                disabled={busy || !history || !connection?.connected || !!active}
                change={(value) => setDraft({ prompt: draft.prompt, options: value })}
              />
              <span className="grow" />
              {active ? (
                <button
                  type="button"
                  className="cw-send"
                  aria-label="停止 Codex"
                  disabled={busy}
                  onClick={stop}
                >
                  <Square size={16} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  className="cw-send"
                  aria-label="发送给 Codex"
                  disabled={!canSend}
                  onClick={send}
                >
                  <ArrowUp size={20} />
                </button>
              )}
            </div>
            {options.approvalsReviewer === 'auto_review' && (
              <p className="cw-choice-hint">
                Codex 按风险审批，获批后可能在项目沙箱外执行。需要你确认时仍会提示。
              </p>
            )}
            {options.effort === 'ultra' && (
              <p className="cw-choice-hint">超高思考可自动委派子任务，可能消耗更多额度。</p>
            )}
            {options.effort === 'persistent' && (
              <p className="cw-choice-hint">持续思考可能消耗更多额度。Web 单轮任务最长 60 分钟。</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
