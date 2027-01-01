import { useState, type FormEvent } from 'react';
import { Copy, Download } from 'lucide-react';
import { api, post, remove } from '../../client/api';
import { copyText } from '../../client/clipboard';
import { ErrorNote, Modal, PageHeader, Spinner, useLoad } from '../../client/components';
import { useWorkspace } from '../../client/context';
import { createCodexInstaller } from './codex-installer';
import { LedgerSettings, PoolSettings } from './pool-settings';
import { DeviceRouteDialog, DeviceRouteFields, readDeviceRoute } from './device-route';
import { accountStatus, statusLabel } from './pool-format';
import type { GatewayPool, PoolDevice } from './pool-types';
import './gateway.css';

type GatewayKey = { id: string; name: string; prefix: string; createdAt: number };
type GatewaySettings = { configured: boolean; keys: GatewayKey[] };

const adminPath = '/admin/openai-gateway';
const installerFile = 'install-codex-drift.sh';
const driftOrigin = 'https://drift.kakamlab.com';
const installCommand = `curl -fsSL ${driftOrigin}/install.sh | bash`;

export function GatewaySettingsPage() {
  const { user } = useWorkspace();
  if (user.role !== 'admin') return <ErrorNote text="需要管理员权限" />;
  return <GatewaySettingsContent key={user.id} />;
}

function TerminalCommand({ command, label }: { command: string; label: string }) {
  const [copyResult, setCopyResult] = useState<'copied' | 'failed'>();
  async function copyCommand() {
    try {
      await copyText(command);
      setCopyResult('copied');
    } catch {
      setCopyResult('failed');
    }
  }

  return (
    <>
      <code className="openai-gateway-command">{command}</code>
      <button className="button" onClick={() => void copyCommand()} aria-live="polite">
        <Copy size={15} aria-hidden="true" />
        {copyResult === 'copied' ? label + '已复制' : '复制' + label}
      </button>
      {copyResult === 'failed' && <ErrorNote text="复制失败，请选中命令手动复制。" />}
    </>
  );
}

function CodexTerminalSetup() {
  return (
    <section className="openai-gateway-install-section">
      <h3>配置 Codex CLI</h3>
      <p className="small muted">
        在开发机的终端运行，按提示粘贴设备密钥。若已有可用的 codex-drift，按回车即可沿用密钥。
      </p>
      <TerminalCommand command={installCommand} label="配置命令" />
      <p className="small muted">
        配置完成后，在项目目录直接运行 <code>codex</code>。
      </p>
      <details>
        <summary>看不到用量？检查开发机是否连到 Drift</summary>
        <p className="small muted">
          在使用 Codex
          的终端执行，检查默认配置和设备路由。命令不会改写配置或调用模型。到看板按设备编号查看接入时间和最近实际出站。
        </p>
        <TerminalCommand command={installCommand + ' -s -- --check'} label="检查命令" />
        <p className="small muted">
          使用独立启动器时把末尾参数换成 <code>--check-drift</code>。其他客户端可用{' '}
          <code>--check-key</code> 隐藏输入设备密钥，只验证该密钥。
        </p>
      </details>
    </section>
  );
}

function IssuedKeyDialog({ deviceKey, close }: { deviceKey: string; close: () => void }) {
  const [feedback, setFeedback] = useState('');
  const [failure, setFailure] = useState('');
  const pasteScript = createCodexInstaller(location.origin);

  async function copy(value: string, label: string) {
    setFailure('');
    try {
      await copyText(value);
      setFeedback(`${label}已复制`);
    } catch {
      setFeedback('');
      setFailure('复制失败，请选中文本后手动复制。');
    }
  }

  function download() {
    setFailure('');
    try {
      const script = createCodexInstaller(location.origin, deviceKey);
      const url = URL.createObjectURL(new Blob([script], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = installerFile;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setFeedback('已生成带有设备密钥的安装文件。');
    } catch (error) {
      setFeedback('');
      setFailure((error as Error).message);
    }
  }

  return (
    <Modal title="保存设备密钥并配置 Codex" close={close} className="openai-gateway-install">
      <p className="small muted">完整设备密钥仅显示这一次，请在关闭前复制并保存。</p>
      <label className="openai-gateway-secret">
        开发机转发密钥
        <textarea
          aria-label="开发机转发密钥"
          readOnly
          value={deviceKey}
          rows={2}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <button className="button" onClick={() => void copy(deviceKey, '设备密钥')}>
        <Copy size={15} aria-hidden="true" />
        复制设备密钥
      </button>
      {location.origin === driftOrigin && <CodexTerminalSetup />}
      <details className="openai-gateway-install-section" open={location.origin !== driftOrigin}>
        <summary>使用独立启动器 codex-drift</summary>
        <p className="small muted">
          在目标机用 Bash 运行下载的文件，再用 <code>~/.local/bin/codex-drift</code> 启动。
          文件含完整设备密钥，请仅保存在自己的设备上。
        </p>
        <code className="openai-gateway-command">bash {installerFile}</code>
        <button className="button" onClick={download}>
          <Download size={15} aria-hidden="true" />
          下载已配置脚本
        </button>
        <details className="openai-gateway-install-section">
          <summary>在远端终端粘贴安装</summary>
          <p className="small muted">将脚本粘贴到目标机的 Bash 或 Zsh，再按提示粘贴设备密钥。</p>
          <label className="openai-gateway-secret">
            终端安装脚本
            <textarea
              aria-label="终端安装脚本"
              readOnly
              rows={5}
              spellCheck={false}
              value={pasteScript}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
          <button className="button" onClick={() => void copy(pasteScript, '安装脚本')}>
            <Copy size={15} aria-hidden="true" />
            复制安装脚本
          </button>
        </details>
      </details>
      <ErrorNote text={failure} />
      {feedback && (
        <p className="small" role="status">
          {feedback}
        </p>
      )}
      <div className="modal-actions">
        <button className="button" onClick={close}>
          完成
        </button>
      </div>
    </Modal>
  );
}

function GatewaySettingsContent() {
  const { data, error, reload } = useLoad(() => api<GatewaySettings>(adminPath));
  const pool = useLoad(() => api<GatewayPool>(`${adminPath}/pool`));
  const [routing, setRouting] = useState<PoolDevice>();
  const [name, setName] = useState('');
  const availableGroups = [
    ...new Set(
      pool.data?.upstreams
        .filter((row) => row.enabled && !row.legacyOnly)
        .map((row) => row.routeGroup),
    ),
  ];
  const [groupChoice, setGroupChoice] = useState('');
  const group = availableGroups.includes(groupChoice)
    ? groupChoice
    : availableGroups.includes('default')
      ? 'default'
      : availableGroups[0];
  const [issuedKey, setIssuedKey] = useState('');
  const [revoking, setRevoking] = useState<GatewayKey>();
  const [busy, setBusy] = useState<'save' | 'issue' | 'revoke' | null>(null);
  const [failure, setFailure] = useState('');
  const [feedback, setFeedback] = useState('');
  const baseUrl = `${location.origin}/api/openai/v1`;

  async function saveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get('apiKey') ?? '').trim();
    if (!apiKey) {
      setFeedback('');
      setFailure('请输入 OpenAI 密钥。');
      return;
    }
    setBusy('save');
    setFailure('');
    setFeedback('');
    try {
      await api(`${adminPath}/config`, { method: 'PUT', body: JSON.stringify({ apiKey }) });
      form.reset();
      setFeedback(data?.configured ? '已更换 OpenAI 密钥。' : '已保存 OpenAI 密钥。');
      reload();
      pool.reload();
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !name.trim() || !data?.configured) return;
    const form = new FormData(event.currentTarget);
    setBusy('issue');
    setFailure('');
    setFeedback('');
    try {
      const result = await post<{ key: string }>(`${adminPath}/keys`, {
        name: name.trim(),
        ...(group && { routeGroup: group, ...readDeviceRoute(form) }),
      });
      setIssuedKey(result.key);
      setName('');
      reload();
      pool.reload();
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function revoke() {
    if (!revoking || busy) return;
    setBusy('revoke');
    setFailure('');
    setFeedback('');
    try {
      await remove(`${adminPath}/keys/${encodeURIComponent(revoking.id)}`);
      setFeedback(`已撤销「${revoking.name}」`);
      setRevoking(undefined);
      reload();
      pool.reload();
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function copyAddress() {
    setFailure('');
    try {
      await copyText(baseUrl);
      setFeedback('接口地址已复制。');
    } catch {
      setFeedback('');
      setFailure('复制失败，请选中地址后手动复制。');
    }
  }

  return (
    <div className="page openai-gateway">
      <PageHeader
        eyebrow="管理员设置"
        title="Codex 转发"
        description="管理上游密钥、月度预算和设备路由。"
        action={
          <a className="button" href="#/usage/openai-gateway">
            查看转发看板
          </a>
        }
      />
      <ErrorNote text={error} />
      {error && (
        <button className="button" onClick={reload}>
          重新加载
        </button>
      )}
      {!data && !error && <Spinner />}
      {data && (
        <>
          {pool.data && (
            <PoolSettings pool={pool.data} reload={pool.reload} updated={reload}>
              <p className="small muted">
                下方可快速接入 OpenAI 官方服务。其他服务请选择「添加上游密钥」中的「自定义」。
              </p>
              <form className="openai-gateway-form" onSubmit={saveConfig}>
                <label>
                  {data.configured ? '新的 OpenAI API 密钥' : 'OpenAI API 密钥'}
                  <input
                    type="password"
                    name="apiKey"
                    autoComplete="new-password"
                    maxLength={4096}
                    spellCheck={false}
                    required
                    disabled={!!busy}
                  />
                </label>
                <button className="button primary" disabled={!!busy}>
                  {busy === 'save'
                    ? '保存中…'
                    : data.configured
                      ? '更换 OpenAI 密钥'
                      : '保存 OpenAI 密钥'}
                </button>
              </form>
            </PoolSettings>
          )}
          {pool.error && (
            <>
              <ErrorNote text={pool.error} />
              <button className="button" onClick={pool.reload}>
                重新加载密钥池
              </button>
            </>
          )}
          <section className="panel openai-gateway-panel">
            <div className="gateway-pool-heading">
              <h2>设备路由</h2>
              <span className="small muted">{data.keys.length} 台设备</span>
            </div>
            {data.keys.length ? (
              <ul className="openai-gateway-keys">
                {data.keys.map((key) => {
                  const device = pool.data?.devices.find((row) => row.id === key.id);
                  const fixed = pool.data?.upstreams.find(
                    (row) => row.id === device?.fixedUpstreamId,
                  );
                  const accounts = pool.data?.accounts ?? [];
                  const fixedAccount = accounts.find((account) => account.id === fixed?.id);
                  const status = fixedAccount ? accountStatus(fixedAccount) : 'ready';
                  const order =
                    device?.upstreamOrder
                      ?.map((id) => accounts.find((row) => row.id === id))
                      .filter((row) => !!row) ?? [];
                  const preferred = order.find((row) => accountStatus(row) === 'ready');
                  return (
                    <li key={key.id}>
                      <div>
                        <strong>{key.name}</strong>{' '}
                        <span className="small muted">#{key.id.slice(0, 8)}</span>
                        <p className="small muted">
                          <code>{key.prefix}…</code> ·{' '}
                          <time dateTime={new Date(key.createdAt).toISOString()}>
                            {new Date(key.createdAt).toLocaleDateString()}
                          </time>
                        </p>
                        {device && (
                          <p className="small muted">
                            路由组 {device.routeGroup} ·{' '}
                            {fixed
                              ? `固定 ${fixed.name}`
                              : order.length
                                ? '主备顺序'
                                : device.allowCustomUpstreams
                                  ? '自动均衡 · 含自定义'
                                  : '自动均衡 · 仅官方'}
                            {fixed && status === 'ready' && ' · 不自动切换'}
                            {fixed && status !== 'ready' && (
                              <span className="gateway-account-alert">
                                {' '}
                                · {statusLabel(status)}
                                ，固定路由不会自动换 Key
                              </span>
                            )}
                          </p>
                        )}
                        {order.length > 0 && (
                          <ol className="gateway-path" aria-label={key.name + ' 的主备顺序'}>
                            {order.map((row) => {
                              const state = accountStatus(row);
                              return (
                                <li key={row.id} data-priority={row === preferred}>
                                  <span>
                                    {row.name}
                                    {row === preferred && ' · 优先'}
                                  </span>
                                  {state !== 'ready' && (
                                    <span className="gateway-account-alert">
                                      {statusLabel(state)}
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </div>
                      <div className="gateway-pool-actions">
                        {device && (
                          <button
                            className="button"
                            aria-label={`配置 ${key.name} 路由`}
                            onClick={() => setRouting(device)}
                          >
                            配置路由
                          </button>
                        )}
                        <button
                          className="button"
                          aria-label={`撤销 ${key.name}`}
                          disabled={!!busy}
                          onClick={() => {
                            setFailure('');
                            setFeedback('');
                            setRevoking(key);
                          }}
                        >
                          撤销
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted small">尚未签发开发机密钥。</p>
            )}
          </section>
          {pool.data && <LedgerSettings pool={pool.data} reload={pool.reload} />}
          <section className="panel openai-gateway-panel">
            <h2>开发机接入</h2>
            <label>
              接口地址
              <input readOnly value={baseUrl} onFocus={(event) => event.currentTarget.select()} />
            </label>
            <button className="button" onClick={() => void copyAddress()}>
              <Copy size={15} aria-hidden="true" />
              复制接口地址
            </button>
            {data.configured ? (
              <form className="openai-gateway-form" onSubmit={issue}>
                <label>
                  设备名称
                  <input
                    name="name"
                    placeholder="例如：工作笔记本"
                    maxLength={80}
                    required
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={!!busy}
                  />
                </label>
                {availableGroups.length > 0 && (
                  <label>
                    设备路由组
                    <select
                      name="routeGroup"
                      disabled={!!busy}
                      value={group}
                      onChange={(e) => setGroupChoice(e.target.value)}
                    >
                      {availableGroups.map((group) => (
                        <option key={group}>{group}</option>
                      ))}
                    </select>
                  </label>
                )}
                {pool.data && group && (
                  <DeviceRouteFields key={group} group={group} pool={pool.data} />
                )}
                <button className="button primary" disabled={!!busy || !name.trim() || !pool.data}>
                  {busy === 'issue' ? '签发中…' : '签发设备密钥'}
                </button>
              </form>
            ) : (
              <p className="small muted">保存上游密钥后即可签发设备密钥。</p>
            )}
            {location.origin === driftOrigin && <CodexTerminalSetup />}
            <details>
              <summary>将已有的 codex-drift 配置导入 CC Switch</summary>
              <p className="small muted">
                在已配置的开发机上运行以下命令，再在装有 CC Switch 的电脑上打开生成的 HTML。
                文件包含这台设备的密钥。
              </p>
              <code className="openai-gateway-command">
                curl -fsSL https://drift.kakamlab.com/export-cc-switch.sh | bash
              </code>
              <a href="/export-cc-switch.sh" download>
                下载配置导出脚本
              </a>
            </details>
          </section>
        </>
      )}
      {!revoking && <ErrorNote text={failure} />}
      {feedback && (
        <p className="small" role="status">
          {feedback}
        </p>
      )}
      {routing && pool.data && (
        <DeviceRouteDialog
          device={routing}
          upstreams={pool.data.upstreams}
          accounts={pool.data.accounts}
          saved={pool.reload}
          close={() => setRouting(undefined)}
        />
      )}
      {issuedKey && <IssuedKeyDialog deviceKey={issuedKey} close={() => setIssuedKey('')} />}
      {revoking && (
        <Modal
          title="撤销转发密钥"
          close={() => {
            if (!busy) {
              setRevoking(undefined);
              setFailure('');
            }
          }}
        >
          <p>撤销后，「{revoking.name}」将无法再用这把密钥发起请求。</p>
          <ErrorNote text={failure} />
          <div className="modal-actions">
            <button
              className="button"
              disabled={!!busy}
              onClick={() => {
                setRevoking(undefined);
                setFailure('');
              }}
            >
              取消
            </button>
            <button className="button primary" disabled={!!busy} onClick={() => void revoke()}>
              {busy === 'revoke' ? '撤销中…' : '确认撤销'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
