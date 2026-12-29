import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  FolderOpen,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  SquarePen,
  SquareTerminal,
} from 'lucide-react';
import { api, post, patch } from '../../client/api';
import { ErrorNote, Modal, PageHeader, Spinner, useLoad } from '../../client/components';
import { useWorkspace } from '../../client/context';
import { usePatternColors } from '../../client/color-pattern';
import { ProjectFilesView, ImportDialog } from './files';
import { CodexChat, type Draft } from './chat';
import type { CodexConnection, CodexProject, CodexThread } from './types';
import './codex.css';

const root = '/codex-web/projects';

function Account({ connection, refresh }: { connection?: CodexConnection; refresh: () => void }) {
  return (
    <div className="cw-account">
      <span className="cw-dot" data-online={connection?.connected} />
      <span>
        {connection?.connected
          ? 'ChatGPT ' + (connection.plan ?? '')
          : connection
            ? '未连接'
            : '正在连接'}
      </span>
      <button
        type="button"
        className="icon-button"
        title="刷新连接"
        aria-label="刷新连接"
        onClick={refresh}
      >
        <RefreshCw size={15} />
      </button>
    </div>
  );
}

function ProjectEditor({
  edit,
  close,
  saved,
}: {
  edit?: CodexProject;
  close: () => void;
  saved: (thread?: string) => void;
}) {
  const [name, setName] = useState(edit?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(archive = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (edit) {
        await patch(
          root + '/' + edit.id,
          archive ? { archived: !edit.archived } : { name: name.trim() },
        );
        saved();
      } else {
        const result = await post<{ threadId: string }>(root, { name: name.trim() });
        saved(result.threadId);
      }
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={edit ? '管理项目' : '新建项目'}
      close={() => {
        if (!busy) close();
      }}
      className="cw-modal"
    >
      <form
        className="cw-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          项目名称
          <input
            autoFocus
            value={name}
            maxLength={60}
            placeholder="例如，产品设计文档"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <p className="cw-hint">
          {edit
            ? '归档保留文件和历史，恢复后可继续工作。'
            : '项目内的对话共用一个工作目录。导入资料会保留项目副本，原件过期后仍可读取。'}
        </p>
        <ErrorNote text={error} />
        <div className="cw-actions">
          {edit && (
            <button
              className="button soft"
              type="button"
              disabled={busy}
              onClick={() => void submit(true)}
            >
              {edit.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}
              {edit.archived ? '恢复项目' : '归档项目'}
            </button>
          )}
          <span className="grow" />
          <button type="button" className="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button type="submit" className="button primary" disabled={busy || !name.trim()}>
            {edit ? '保存' : '创建项目'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ProjectIndex({
  projects,
  open,
  edit,
  connection,
  refresh,
}: {
  projects: CodexProject[];
  open: (id: string) => void;
  edit: (project?: CodexProject) => void;
  connection?: CodexConnection;
  refresh: () => void;
}) {
  const colors = usePatternColors();
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState('');
  const visible = projects.filter(
    (p) => p.archived === archived && p.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <div className="page cw-index">
      <PageHeader
        eyebrow="CODEX WEB"
        title="我的项目"
        description="用 ChatGPT 账号运行 Codex，按项目管理对话与文件。"
        action={
          <button className="button primary" onClick={() => edit()}>
            <Plus size={16} />
            新建项目
          </button>
        }
      />
      <div className="cw-index-tools">
        <Account connection={connection} refresh={refresh} />
        <span className="grow" />
        {projects.length > 4 && (
          <input
            aria-label="搜索项目"
            type="search"
            value={query}
            placeholder="搜索项目"
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        {(archived || projects.some((p) => p.archived)) && (
          <button
            className="button soft"
            aria-pressed={archived}
            onClick={() => setArchived(!archived)}
          >
            <Archive size={16} />
            {archived ? '返回项目' : '已归档'}
          </button>
        )}
      </div>
      {visible.length > 0 ? (
        <div className="cw-cards">
          {visible.map((project) => {
            const running = project.threads.filter((t) => t.running).length;
            return (
              <article
                className="cw-card"
                key={project.id}
                style={colors.style({ key: project.id })}
              >
                <button
                  className="cw-card-open"
                  aria-label={'打开项目 ' + project.name}
                  onClick={() =>
                    open(
                      project.threads.find((t) => t.running)?.id ??
                        project.threads[0]?.id ??
                        project.id,
                    )
                  }
                >
                  <span className="cw-folder">
                    <Folder size={24} />
                  </span>
                  <strong>{project.name}</strong>
                  <span className="cw-caption">
                    {project.threads.length} 个对话 ·{' '}
                    {running
                      ? running + ' 个运行中'
                      : new Date(project.updatedAt).toLocaleDateString('zh-CN') + ' 更新'}
                  </span>
                  <ChevronRight size={16} />
                </button>
                <button
                  className="icon-button"
                  title="管理项目"
                  aria-label={'管理项目 ' + project.name}
                  onClick={() => edit(project)}
                >
                  <Pencil size={16} />
                </button>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="cw-welcome">
          <SquareTerminal size={40} strokeWidth={1.5} />
          <h2>{query ? '没有匹配的项目' : archived ? '没有已归档的项目' : '从一个项目开始'}</h2>
          {!query && !archived && (
            <>
              <p>创建项目后，可以从信息中转站或产物空间选取资料，也可以直接描述任务。</p>
              <button type="button" className="button" onClick={() => edit()}>
                <FolderPlus size={16} />
                创建第一个项目
              </button>
            </>
          )}
        </div>
      )}
      <p className="cw-hint">
        登录和模型权限由 Monitor 管理。项目目录位于共享的 Codex 容器内，请只处理可信资料。
      </p>
    </div>
  );
}

function Workbench({
  project,
  thread,
  connection,
  refresh,
  edit,
  reload,
  drafts,
}: {
  project: CodexProject;
  thread: CodexThread;
  connection?: CodexConnection;
  refresh: () => void;
  edit: () => void;
  reload: () => void;
  drafts: Map<string, Draft>;
}) {
  const { navigate, notify, features } = useWorkspace();
  const [panel, setPanel] = useState<'threads' | 'files' | 'import'>();
  const [wide, setWide] = useState(() => window.matchMedia('(min-width:1161px)').matches);
  useEffect(() => {
    const rail = window.matchMedia('(min-width:1161px)');
    const change = () => {
      setWide(rail.matches);
      if (rail.matches) setPanel((value) => (value === 'files' ? undefined : value));
    };
    rail.addEventListener('change', change);
    return () => rail.removeEventListener('change', change);
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, reloadFiles] = useState(0);
  const [draft, setCurrent] = useState<Draft>(
    () => drafts.get(thread.id) ?? { prompt: '', model: '' },
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const relay = features.some((f) => f.id === 'relay' && f.enabled);
  const setDraft = (next: Draft) => {
    drafts.set(thread.id, next);
    setCurrent(next);
  };
  const refer = (path: string) => {
    setDraft({
      model: draft.model,
      prompt:
        (draft.prompt ? draft.prompt + '\n' : '') + '请读取项目文件 ' + JSON.stringify(path) + ' ',
    });
    setPanel(undefined);
    requestAnimationFrame(() => input.current?.focus());
  };
  async function newThread() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await post<{ threadId: string }>(root + '/' + project.id + '/threads');
      reload();
      setPanel(undefined);
      navigate('codex-web', result.threadId);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const files = (
    <ProjectFilesView
      revision={revision}
      project={project}
      relay={relay}
      refer={refer}
      openImport={() => setPanel('import')}
    />
  );
  return (
    <div className="cw-desk">
      <div className="cw-toolbar">
        <button
          className="icon-button"
          title="所有项目"
          aria-label="所有项目"
          onClick={() => navigate('codex-web')}
        >
          <ArrowLeft size={19} />
        </button>
        <button className="cw-thread" onClick={() => setPanel('threads')} aria-label="切换项目对话">
          <span>
            <strong>{project.name}</strong>
            <small>{thread.title}</small>
          </span>
          <ChevronDown size={16} />
        </button>
        <button className="icon-button" title="管理项目" aria-label="管理项目" onClick={edit}>
          <Pencil size={16} />
        </button>
        <span className="grow" />
        <Account connection={connection} refresh={refresh} />
        {!project.archived && (
          <button
            className="icon-button"
            title="新建对话"
            aria-label="新建 Codex 对话"
            disabled={busy}
            onClick={newThread}
          >
            <SquarePen size={18} />
          </button>
        )}
        <button
          className="icon-button cw-show-files"
          title="项目文件"
          aria-label="项目文件"
          onClick={() => setPanel('files')}
        >
          <FolderOpen size={19} />
        </button>
      </div>
      <ErrorNote text={error} />
      <div className="cw-panes">
        <CodexChat
          thread={thread}
          project={project}
          connection={connection}
          draft={draft}
          setDraft={setDraft}
          input={input}
          relay={relay}
          refresh={refresh}
          openImport={() => setPanel('import')}
          reload={reload}
          refreshFiles={() => reloadFiles((n) => n + 1)}
        />
        {wide && <aside className="cw-rail">{files}</aside>}
      </div>
      {panel === 'threads' && (
        <Modal title="项目对话" close={() => setPanel(undefined)} className="cw-modal">
          <p className="cw-hint">各对话独立保留历史，共用「{project.name}」的项目文件。</p>
          <div className="cw-picker">
            {project.threads.map((t) => (
              <button
                key={t.id}
                className="cw-row"
                aria-current={t.id === thread.id}
                onClick={() => {
                  setPanel(undefined);
                  navigate('codex-web', t.id);
                }}
              >
                <MessageSquare size={17} />
                <span>
                  {t.title}
                  <small>
                    {t.running ? '运行中' : new Date(t.updatedAt).toLocaleString('zh-CN')}
                  </small>
                </span>
              </button>
            ))}
          </div>
          {!project.archived && (
            <button className="button primary" onClick={newThread} disabled={busy}>
              <Plus size={16} />
              新建对话
            </button>
          )}
        </Modal>
      )}
      {panel === 'files' && (
        <Modal
          title="项目文件"
          close={() => setPanel(undefined)}
          className="cw-modal cw-file-dialog"
        >
          {files}
        </Modal>
      )}
      {panel === 'import' && (
        <ImportDialog
          project={project}
          relay={relay}
          close={() => setPanel(undefined)}
          imported={(file) => {
            reloadFiles((n) => n + 1);
            refer(file.path);
            notify('已复制到项目，可在发送前编辑提问');
          }}
        />
      )}
    </div>
  );
}

export function CodexWebPage() {
  const { user } = useWorkspace();
  return <CodexWeb key={user.id} />;
}

function CodexWeb() {
  const { conversationId: route, navigate, user } = useWorkspace();
  const status = useLoad(() => api<CodexConnection>('/codex-web/status'));
  const projects = useLoad(() => api<CodexProject[]>(root));
  const drafts = useRef(new Map<string, Draft>());
  const [edit, setEdit] = useState<CodexProject | 'new'>();
  const project = projects.data?.find(
    (p) => p.id === route || p.threads.some((t) => t.id === route),
  );
  const thread =
    project?.threads.find((t) => t.id === route) ??
    project?.threads.find((t) => t.running) ??
    project?.threads[0];
  const previous = useRef(route);
  useEffect(() => {
    if (route !== previous.current && (!route || !thread)) projects.reload();
    previous.current = route;
  }, [route]);
  // The selected conversation has its own SSE stream. Refresh only while an
  // unobserved task could leave a project marked busy after changing pages.
  useEffect(() => {
    if (!projects.data?.some((p) => p.threads.some((t) => t.running && t.id !== thread?.id)))
      return;
    const timer = window.setTimeout(projects.reload, 4000);
    return () => window.clearTimeout(timer);
  }, [projects.data, projects.error, thread?.id]);
  if (status.data && !status.data.configured)
    return (
      <div className="page cw-index">
        <PageHeader
          eyebrow="CODEX WEB"
          title="连接 Codex"
          description="此插件需要 Monitor 的服务接入密钥和独立的项目目录。"
        />
        <p>在服务器启用 Codex Compose 配置，并将 CODEX_WEB_OWNER_ID 设为你的管理员 ID。</p>
        <code>{user.id}</code>
        <p className="cw-hint">
          密钥只保存在服务器，登录 ChatGPT 请前往 Monitor 的「Codex 接入管理」。
        </p>
        <button type="button" className="button" onClick={status.reload}>
          <RefreshCw size={16} />
          重新检查
        </button>
      </div>
    );
  if (!projects.data)
    return projects.error ? (
      <div className="page">
        <ErrorNote text={projects.error} />
        <button
          className="button"
          onClick={() => {
            status.reload();
            projects.reload();
          }}
        >
          重新加载
        </button>
      </div>
    ) : (
      <Spinner />
    );
  return (
    <>
      <ErrorNote text={projects.error || (!thread ? status.error || status.data?.error : '')} />
      {route && project && thread ? (
        <Workbench
          key={thread.id}
          project={project}
          thread={thread}
          connection={
            status.error
              ? { configured: true, connected: false, error: status.error, models: [] }
              : status.data
          }
          drafts={drafts.current}
          refresh={status.reload}
          reload={projects.reload}
          edit={() => setEdit(project)}
        />
      ) : (
        <ProjectIndex
          projects={projects.data}
          connection={status.data}
          refresh={() => {
            projects.reload();
            status.reload();
          }}
          open={(id) => navigate('codex-web', id)}
          edit={(p) => setEdit(p ?? 'new')}
        />
      )}
      {edit && (
        <ProjectEditor
          edit={edit === 'new' ? undefined : edit}
          close={() => setEdit(undefined)}
          saved={(id) => {
            setEdit(undefined);
            projects.reload();
            if (id) navigate('codex-web', id);
          }}
        />
      )}
    </>
  );
}
