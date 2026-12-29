import { useEffect, useState } from 'react';
import {
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  Download,
  File,
  FileText,
  Folder,
  FolderOpen,
  Inbox,
  Paperclip,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { api, post } from '../../client/api';
import { ErrorNote, Modal, Spinner, useLoad } from '../../client/components';
import { useWorkspace } from '../../client/context';
import { SegmentedControl } from '../../client/segmented-control';
import { ProductionLibrary } from '../llm-production/library';
import { productionBytes } from '../llm-production/presentation';
import { productionLimits, type ProductionList } from '../llm-production/types';
import type { RelayCard } from '../relay/types';
import { uploadAttachment } from '../relay/attachment-client';
import type { CodexProject, ProjectFile, ProjectListing } from './types';

const root = '/codex-web/projects/';
type ImportSource = 'relay' | 'production' | 'device';
interface Source {
  key: string;
  name: string;
  description: string;
  size: number;
  artifactId?: string;
  cardId?: string;
  attachmentId?: string;
}

async function sources(source: ImportSource): Promise<Source[]> {
  if (source === 'device') return [];
  if (source === 'production') {
    const data = await api<ProductionList>('/llm-production/artifacts');
    return data.artifacts.map((a) => ({
      key: a.id,
      name: a.name,
      description: a.spaceName,
      size: a.size,
      artifactId: a.id,
    }));
  }
  const cards = await api<RelayCard[]>('/relay');
  const results: Source[] = [];
  for (const card of cards) {
    if (!card.contentExpired && card.content)
      results.push({
        key: card.id,
        cardId: card.id,
        name: card.title || '未命名卡片',
        description: 'Markdown · ' + card.content.slice(0, 70),
        size: new Blob([card.content]).size,
      });
    for (const a of card.attachments)
      results.push({
        key: a.id,
        cardId: card.id,
        attachmentId: a.id,
        name: a.filename,
        description: card.title || '中转附件',
        size: a.sizeBytes,
      });
  }
  return results;
}

export function ImportDialog({
  project,
  relay,
  close,
  imported,
}: {
  project: CodexProject;
  relay: boolean;
  close: () => void;
  imported: (file: ProjectFile) => void;
}) {
  const [tab, setTab] = useState<ImportSource>(relay ? 'relay' : 'production');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title="导入资料"
      className="cw-modal"
      close={() => {
        if (!busy) close();
      }}
    >
      {relay && (
        <SegmentedControl<ImportSource>
          label="资料来源"
          value={tab}
          onChange={setTab}
          disabled={busy}
          options={[
            { value: 'relay', label: '信息中转站' },
            { value: 'production', label: '产物空间' },
            { value: 'device', label: '本机文件' },
          ]}
        />
      )}
      <p className="cw-hint">
        复制到「{project.name}」的 inputs 文件夹，最多 20
        MiB。原件过期或删除后，项目副本仍会保留。请只导入可信资料。
      </p>
      <ImportPicker
        key={tab}
        tab={tab}
        project={project}
        imported={imported}
        busy={busy}
        setBusy={setBusy}
      />
    </Modal>
  );
}

function ImportPicker({
  tab,
  project,
  imported,
  busy,
  setBusy,
}: {
  tab: ImportSource;
  project: CodexProject;
  imported: (file: ProjectFile) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [upload, setUpload] = useState<File>();
  const [selection, select] = useState<Source>();
  const { data, error: loadingError, reload } = useLoad(() => sources(tab));
  const rows = data?.filter((file) =>
    (file.name + ' ' + file.description).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const selected = tab === 'device' ? upload : selection;
  const large = (selected?.size ?? 0) > productionLimits.fileBytes;
  async function copy() {
    if (busy || !selected || large) return;
    setBusy(true);
    setError('');
    try {
      let body;
      if (upload) {
        const cardId = await uploadAttachment({
          title: project.name,
          file: upload,
          signal: AbortSignal.timeout(120000),
          onProgress: () => {},
        });
        const card = await api<RelayCard>('/relay/' + cardId);
        const attachment = card.attachments[0];
        if (!attachment) throw new Error('上传的附件不可用');
        body = { cardId, attachmentId: attachment.id };
      } else if (selection) {
        body = selection.artifactId
          ? { artifactId: selection.artifactId }
          : { cardId: selection.cardId, attachmentId: selection.attachmentId };
      }
      imported(
        await post<ProjectFile>(
          root + project.id + (tab === 'production' ? '/import-artifact' : '/import-relay'),
          body,
        ),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {tab === 'device' ? (
        <label className="cw-upload">
          <span>先上传到你的信息中转站，再复制到项目。中转附件默认保留 72 小时。</span>
          <input
            type="file"
            aria-label="选择本机文件"
            disabled={busy}
            onChange={(e) => setUpload(e.target.files?.[0])}
          />
        </label>
      ) : (
        <>
          <input
            type="search"
            aria-label="搜索资料"
            placeholder="搜索资料"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              select(undefined);
            }}
          />
          <div className="cw-picker">
            {!data && !loadingError && <Spinner />}
            {rows?.length === 0 && (
              <p className="cw-hint">{query ? '没有找到匹配的资料' : '这里还没有可用的资料'}</p>
            )}
            {rows?.map((item) => (
              <button
                className="cw-row"
                key={item.key}
                aria-pressed={selection?.key === item.key}
                disabled={busy}
                onClick={() => select(item)}
              >
                {item.attachmentId ? <Paperclip size={18} /> : <FileText size={18} />}
                <span>
                  {item.name}
                  <small>{item.description}</small>
                </span>
                <small>{productionBytes(item.size)}</small>
              </button>
            ))}
          </div>
        </>
      )}
      <ErrorNote text={large ? '文件超过 20 MiB，请选择较小的文件' : error || loadingError} />
      <div className="cw-actions">
        {loadingError && (
          <button className="button" onClick={reload}>
            重新加载
          </button>
        )}
        <span className="grow" />
        <button className="button primary" disabled={!selected || busy || large} onClick={copy}>
          {busy ? '正在导入…' : tab === 'device' ? '上传并导入' : '导入并引用'}
        </button>
      </div>
    </>
  );
}

function FileDialog({
  file,
  project,
  relay,
  refer,
  close,
}: {
  file: ProjectFile;
  project: CodexProject;
  relay: boolean;
  refer: (path: string) => void;
  close: () => void;
}) {
  const { notify } = useWorkspace();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string>();
  const path = root + project.id;
  const url = '/api' + path + '/download?path=' + encodeURIComponent(file.path);
  const large = file.size > productionLimits.fileBytes;
  const text =
    file.size <= 256 * 1024 &&
    /\.(txt|md|yaml|yml|csv|ts|tsx|js|cjs|mjs|py|jsx|css|html|json|go|rs|java|cpp|toml|sh|log|sql|xml|svg)$/i.test(
      file.name,
    );
  useEffect(() => {
    if (!text) return;
    const controller = new AbortController();
    void fetch(url, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('无法预览文件，请刷新目录');
        const value = await response.text();
        if (!controller.signal.aborted) setPreview(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [url, text]);
  async function save(toRelay: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await post(path + (toRelay ? '/export-relay' : '/publish'), { path: file.path });
      if (!toRelay) window.dispatchEvent(new Event('drift:production-changed'));
      notify(toRelay ? '已发送到信息中转站' : '已保存到项目产物');
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="文件详情"
      className="cw-modal"
      close={() => {
        if (!busy) close();
      }}
    >
      <div>
        <strong>{file.path}</strong>
        <p className="cw-hint">{productionBytes(file.size)}</p>
      </div>
      {text &&
        (preview !== undefined ? (
          <pre className="cw-preview">{preview || '空文件'}</pre>
        ) : (
          !error && <Spinner />
        ))}
      <p className="cw-hint">
        {large
          ? '超过 20 MiB，仅可在项目内引用。'
          : '保存到产物会保留当前副本，默认不过期。后续修改不影响已保存的文件。'}
      </p>
      <ErrorNote text={error} />
      <div className="cw-actions">
        {!large && (
          <>
            <a className="button" href={url} download={file.name}>
              <Download size={16} />
              下载
            </a>
            {relay && (
              <button className="button" disabled={busy} onClick={() => save(true)}>
                <Inbox size={16} />
                发到中转站
              </button>
            )}
            {!project.archived && (
              <button className="button" disabled={busy} onClick={() => save(false)}>
                <FolderOpen size={16} />
                保存到产物
              </button>
            )}
          </>
        )}
        {!project.archived && (
          <button className="button primary" disabled={busy} onClick={() => refer(file.path)}>
            引用文件
          </button>
        )}
      </div>
    </Modal>
  );
}

export function ProjectFilesView({
  project,
  relay,
  refer,
  openImport,
  revision,
}: {
  project: CodexProject;
  relay: boolean;
  refer: (path: string) => void;
  openImport: () => void;
  revision: number;
}) {
  const [directory, setDirectory] = useState('');
  const [selected, select] = useState<ProjectFile>();
  const [library, setLibrary] = useState(false);
  const { data, error, reload } = useLoad(
    async () => ({
      directory,
      ...(await api<ProjectListing>(
        root + project.id + '/files?path=' + encodeURIComponent(directory),
      )),
    }),
    [directory, revision],
  );
  return (
    <div className="cw-files">
      <div className="cw-actions">
        <h2>项目文件</h2>
        <span className="grow" />
        <button className="icon-button" aria-label="刷新目录" title="刷新目录" onClick={reload}>
          <RefreshCw size={16} />
        </button>
        {!project.archived && (
          <button
            className="icon-button"
            aria-label="导入资料"
            title="导入资料"
            onClick={openImport}
          >
            <Plus size={18} />
          </button>
        )}
      </div>
      {directory && (
        <button
          className="cw-row"
          onClick={() => setDirectory(directory.split('/').slice(0, -1).join('/'))}
        >
          <ArrowUp size={16} />
          <span>{directory}</span>
        </button>
      )}
      <ErrorNote text={error} />
      <div className="cw-tree">
        {data?.directory !== directory ? (
          !error && <Spinner />
        ) : (
          <>
            {data.files.map((file) => (
              <button
                key={file.path}
                className="cw-row"
                onClick={() => (file.directory ? setDirectory(file.path) : select(file))}
              >
                {file.directory ? <Folder size={17} /> : <File size={17} />}
                <span>{file.name}</span>
                {file.directory ? (
                  <ChevronRight size={16} />
                ) : (
                  <small>{productionBytes(file.size)}</small>
                )}
              </button>
            ))}
            {!data.files.length && <p className="cw-hint">文件夹为空</p>}
            {data.truncated && <p className="cw-hint">当前目录只显示前 500 项</p>}
          </>
        )}
      </div>
      <button className="cw-row cw-library" onClick={() => setLibrary(true)}>
        <FolderOpen size={18} />
        <span>已保存的产物</span>
        <ArrowUpRight size={16} />
      </button>
      {selected && (
        <FileDialog
          project={project}
          relay={relay}
          file={selected}
          close={() => select(undefined)}
          refer={(path) => {
            select(undefined);
            refer(path);
          }}
        />
      )}
      {library && (
        <Modal
          title="项目产物"
          className="cw-modal cw-library-dialog"
          close={() => setLibrary(false)}
        >
          <ProductionLibrary projectId={project.id} />
        </Modal>
      )}
    </div>
  );
}
