import { useState, type FormEvent } from 'react';
import { Copy, Download, Terminal } from 'lucide-react';
import { api, post, remove } from '../../client/api';
import { ErrorNote, Modal, Spinner, useLoad } from '../../client/components';
import { copyText } from '../../client/clipboard';
import type { RelayKey } from './types';

const path = '/relay/cli/keys';
export function RelayCliAccess() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="button" onClick={() => setOpen(true)}>
        <Terminal size={16} aria-hidden="true" />
        命令行
      </button>
      {open && <AccessDialog close={() => setOpen(false)} />}
    </>
  );
}

function AccessDialog({ close }: { close: () => void }) {
  const { data, error, reload } = useLoad(() => api<RelayKey[]>(path));
  const [issued, setIssued] = useState<{ id: string; token: string }>();
  const [confirmId, setConfirmId] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [feedback, setFeedback] = useState('');
  async function update(id?: string, name?: string) {
    setBusy(true);
    setFeedback('');
    setFailure('');
    try {
      if (id) {
        await remove(path + '/' + id);
        if (issued?.id === id) setIssued(undefined);
        setFeedback('密钥已撤销，卡片和附件保持不变。');
        setConfirmId('');
      } else {
        setIssued(await post<{ id: string; token: string }>(path, { name }));
      }
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function issue(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void update(undefined, String(new FormData(e.currentTarget).get('name')).trim());
  }
  return (
    <Modal title="命令行中转" close={() => !busy && close()}>
      <div className="relay-cli">
        <p>
          密钥可读取你的全部中转卡片、上传和下载，无法编辑、持久化或删除。每台设备建议单独签发。
        </p>
        <a href="/drift-relay.mjs" className="button" download="drift-relay.mjs">
          <Download size={16} aria-hidden="true" />
          下载 CLI · Node.js 24+
        </a>
        <p className="small muted">
          设置环境变量 DRIFT_RELAY_URL 为 <code>{window.location.origin}</code>，将中转密钥保存到
          DRIFT_RELAY_TOKEN。请勿把密钥写入命令历史。
        </p>
        <pre>
          node drift-relay.mjs upload note.md -a data.csv{'\n'}node drift-relay.mjs list{'\n'}node
          drift-relay.mjs download 卡片ID -o note.md
        </pre>
        {issued ? (
          <div>
            <label>
              中转密钥（仅显示一次）
              <input
                readOnly
                type="password"
                autoComplete="off"
                value={issued.token}
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
            <div className="relay-cli-actions">
              <button
                type="button"
                className="button primary"
                onClick={async () => {
                  try {
                    await copyText(issued.token);
                    setFeedback('已复制密钥');
                    setFailure('');
                  } catch {
                    setFailure('复制失败，请手动选择密钥复制。');
                  }
                }}
              >
                <Copy size={16} aria-hidden="true" />
                复制密钥
              </button>
              <button
                type="button"
                className="button"
                onClick={() => {
                  setIssued(undefined);
                  setFeedback('');
                }}
              >
                已保存
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={issue}>
            <label>
              设备名称
              <input
                required
                name="name"
                maxLength={80}
                placeholder="例如 工作笔记本"
                disabled={busy}
              />
            </label>
            <button className="button primary" disabled={busy}>
              签发中转密钥
            </button>
          </form>
        )}
        <ErrorNote text={failure || error} />
        {feedback && <p role="status">{feedback}</p>}
        {error ? (
          <button className="button" onClick={reload}>
            重新加载密钥
          </button>
        ) : !data ? (
          <Spinner />
        ) : (
          data.map((key) => (
            <div className="relay-cli-key" key={key.id}>
              <div>
                <strong>{key.name}</strong>
                <p className="small muted">
                  签发于 {new Date(key.createdAt).toLocaleString()} ·{' '}
                  {key.lastUsedAt
                    ? '上次使用 ' + new Date(key.lastUsedAt).toLocaleString()
                    : '尚未使用'}
                </p>
              </div>
              {confirmId === key.id ? (
                <div className="relay-cli-actions">
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => setConfirmId('')}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => update(key.id)}
                  >
                    确认撤销
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  aria-label={'撤销 ' + key.name}
                  onClick={() => setConfirmId(key.id)}
                >
                  撤销
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </Modal>
  );
}
