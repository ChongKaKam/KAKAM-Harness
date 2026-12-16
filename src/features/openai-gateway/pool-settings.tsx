import { useState, type ReactNode } from 'react';
import { api, patch, post } from '../../client/api';
import { ErrorNote } from '../../client/components';
import type { GatewayPool, PoolDevice, PoolUpstream, KeyAccount } from './pool-types';
import { poolAdminPath as base, fieldText as text, optionalNumber, EditDialog } from './pool-form';
import { PriceSettings } from './pool-billing';
import { cost, count, statusLabel, usd } from './pool-format';

function UpstreamDialog({
  current,
  close,
  saved,
}: {
  current?: PoolUpstream;
  close: () => void;
  saved: () => void;
}) {
  const [models, setModels] = useState(current?.models.join('\n') ?? '');
  const [probe, setProbe] = useState<string[]>();
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState('');
  async function test() {
    if (!current || testing) return;
    setTesting(true);
    setTestError('');
    setProbe(undefined);
    try {
      const result = await post<{ models: string[] }>(
        `${base}/upstreams/${encodeURIComponent(current.id)}/test`,
      );
      setProbe(result.models);
    } catch (failure) {
      setTestError((failure as Error).message);
    } finally {
      setTesting(false);
    }
  }
  async function save(form: FormData) {
    const apiKey = text(form, 'apiKey');
    const body = {
      name: text(form, 'name'),
      ...(apiKey && { apiKey }),
      organization: text(form, 'organization'),
      project: text(form, 'project'),
      region: text(form, 'region'),
      routeGroup: text(form, 'routeGroup'),
      models: [...new Set(models.split(/[，,\s]+/).filter(Boolean))],
      weight: Number(text(form, 'weight')),
      monthlyBudgetUsd: optionalNumber(form, 'budget'),
      budgetMode: text(form, 'mode'),
      enabled: text(form, 'enabled') === 'yes',
    };
    return current
      ? patch(`${base}/upstreams/${encodeURIComponent(current.id)}`, body)
      : post(`${base}/upstreams`, body);
  }
  return (
    <EditDialog
      title={current ? `编辑上游 · ${current.name}` : '添加上游密钥'}
      close={close}
      saved={saved}
      save={save}
    >
      <label>
        上游名称
        <input name="name" maxLength={80} required defaultValue={current?.name} />
      </label>
      <label>
        {current ? '替换 OpenAI 密钥（留空沿用）' : 'OpenAI 密钥'}
        <input
          name="apiKey"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          maxLength={4096}
          required={!current}
        />
      </label>
      {current && (
        <p className="small muted">
          替换密钥会沿用该条目的历史费用和月预算，独立余额需要重新设置。需要分开计费时，请添加新上游。
        </p>
      )}
      <div className="gateway-pool-pair">
        <label>
          OpenAI 组织 ID
          <input
            name="organization"
            maxLength={120}
            defaultValue={current?.organization}
            placeholder="org-…（可选）"
          />
        </label>
        <label>
          OpenAI 项目 ID
          <input
            name="project"
            maxLength={120}
            defaultValue={current?.project}
            placeholder="proj_…（可选）"
          />
        </label>
        <label>
          处理区域
          <input name="region" maxLength={120} defaultValue={current?.region} />
        </label>
        <label>
          路由组
          <input
            name="routeGroup"
            maxLength={80}
            defaultValue={current?.routeGroup ?? 'default'}
            required
          />
        </label>
      </div>
      <p className="small muted">
        同组密钥可共同接收该组设备的请求。需要隔离组织或项目时，请使用不同的路由组。
      </p>
      <label>
        可用模型
        <textarea
          name="models"
          rows={2}
          value={models}
          onChange={(e) => setModels(e.target.value)}
          placeholder="每行一个模型 ID，留空允许全部模型"
        />
      </label>
      {current && (
        <div className="gateway-pool-probe">
          <button type="button" className="button" onClick={() => void test()} disabled={testing}>
            {testing ? '测试中…' : '测试已保存密钥的连接'}
          </button>
          <ErrorNote text={testError} />
          {probe && (
            <div role="status">
              <p className="small">已连接，读取到 {probe.length} 个模型。</p>
              {probe.length > 0 && (
                <details>
                  <summary>查看模型列表</summary>
                  <p className="small gateway-pool-models">{probe.join('、')}</p>
                  <button
                    className="button"
                    type="button"
                    onClick={() => setModels(probe.join('\n'))}
                  >
                    填入可用模型
                  </button>
                </details>
              )}
            </div>
          )}
        </div>
      )}
      <div className="gateway-pool-pair">
        <label>
          月预算（USD）
          <input
            name="budget"
            type="number"
            step="0.000001"
            min="0"
            defaultValue={current?.monthlyBudgetUsd ?? ''}
            placeholder="不限额"
          />
        </label>
        <label>
          预算用尽时
          <select name="mode" defaultValue={current?.budgetMode ?? 'warn'}>
            <option value="warn">仅提醒</option>
            <option value="enforce">停止分配</option>
          </select>
        </label>
        <label>
          分配权重
          <input
            name="weight"
            type="number"
            min="1"
            step="1"
            max="1000"
            required
            defaultValue={current?.weight ?? 1}
          />
        </label>
        <label>
          启用状态
          <select name="enabled" defaultValue={current?.enabled === false ? 'no' : 'yes'}>
            <option value="yes">启用</option>
            <option value="no">停用</option>
          </select>
        </label>
      </div>
    </EditDialog>
  );
}

function KeyBalanceDialog({
  account,
  close,
  saved,
}: {
  account: KeyAccount;
  close: () => void;
  saved: () => void;
}) {
  const [clear, setClear] = useState(false);
  return (
    <EditDialog
      title={`${account.name} 的起算余额`}
      close={close}
      saved={saved}
      save={(form) =>
        api(`${base}/upstreams/${account.id}/balance`, {
          method: 'PUT',
          body: JSON.stringify({
            balanceUsd: clear ? null : Number(text(form, 'amount')),
            ...(!clear &&
              text(form, 'confirmedAt') && {
                confirmedAt: new Date(text(form, 'confirmedAt')).getTime(),
              }),
          }),
        })
      }
    >
      <p className="small muted">
        适用于独立计费的 Key。填一次余额，之后自动扣减经此网关产生的费用和在途预留，跨月保留。多把
        Key 共用额度时，请填写组织 ID 并记录组织余额。
      </p>
      {account.confirmedAt !== null && (
        <>
          <p className="small">
            上次记录 {usd(account.balanceUsd)} · {new Date(account.confirmedAt).toLocaleString()} ·
            当前估算 {usd(account.estimatedRemainingUsd)}
          </p>
          <label className="gateway-pool-check">
            <input
              type="checkbox"
              checked={clear}
              onChange={(event) => setClear(event.target.checked)}
            />
            停止跟踪独立余额，保留费用记录
          </label>
        </>
      )}
      {!clear && (
        <>
          <label>
            起算余额（USD）
            <input name="amount" type="number" step="0.000001" min="0" max="1000000000" required />
          </label>
          <label>
            起算时间（本地时间）
            <input type="datetime-local" name="confirmedAt" />
          </label>
          <p className="small muted">
            留空从保存时间开始计算。余额仅供估算，不改变路由或月预算限制。更换密钥或修改组织、项目后需要重新设置。
          </p>
        </>
      )}
    </EditDialog>
  );
}

function BalanceDialog({
  pool,
  organization,
  close,
  saved,
}: {
  pool: GatewayPool;
  organization: string;
  close: () => void;
  saved: () => void;
}) {
  const [selectedOrganization, setSelectedOrganization] = useState(organization);
  const prior = pool.balances.find((item) => item.organization === selectedOrganization.trim());
  return (
    <EditDialog
      title="记录组织余额"
      close={close}
      saved={saved}
      save={(form) =>
        api(`${base}/balances`, {
          method: 'PUT',
          body: JSON.stringify({
            organization: text(form, 'organization'),
            balanceUsd: Number(text(form, 'amount')),
            pauseWhenStale: form.has('pauseWhenStale'),
            ...(text(form, 'confirmedAt') && {
              confirmedAt: new Date(text(form, 'confirmedAt')).getTime(),
            }),
          }),
        })
      }
    >
      <p className="small muted">
        录入你在 OpenAI 账单页看到的余额，网关以该时间为起点扣除本地支出。
      </p>
      <label>
        OpenAI 组织 ID
        <input
          name="organization"
          list="gateway-balance-organizations"
          value={selectedOrganization}
          onChange={(event) => setSelectedOrganization(event.target.value)}
          required
          maxLength={120}
        />
      </label>
      <datalist id="gateway-balance-organizations">
        {[...new Set(pool.upstreams.map((row) => row.organization).filter(Boolean))].map(
          (value) => (
            <option key={value} value={value} />
          ),
        )}
      </datalist>
      <label>
        已确认余额（USD）
        <input name="amount" type="number" step="0.000001" min="0" required />
      </label>
      <label>
        确认时间（本地时间）
        <input type="datetime-local" name="confirmedAt" />
      </label>
      <p className="small muted">留空采用本次保存时间。</p>
      <label className="gateway-pool-check">
        <input
          key={selectedOrganization.trim()}
          type="checkbox"
          name="pauseWhenStale"
          defaultChecked={prior?.pauseWhenStale ?? false}
        />
        超过 30 天未确认余额时，暂停向该组织分配请求
      </label>
    </EditDialog>
  );
}

export function DeviceRouteDialog({
  device,
  upstreams,
  close,
  saved,
}: {
  device: PoolDevice;
  upstreams: PoolUpstream[];
  close: () => void;
  saved: () => void;
}) {
  const [group, setGroup] = useState(device.routeGroup);
  const [fixed, setFixed] = useState(device.fixedUpstreamId ?? '');
  const candidates = upstreams.filter(
    (row) => row.routeGroup === group && (!row.legacyOnly || row.id === device.fixedUpstreamId),
  );
  const groups = [
    ...new Set([
      device.routeGroup,
      ...upstreams.filter((row) => !row.legacyOnly).map((row) => row.routeGroup),
    ]),
  ];
  return (
    <EditDialog
      title={`设备路由 · ${device.name}`}
      close={close}
      saved={saved}
      save={() =>
        patch(`${base}/keys/${encodeURIComponent(device.id)}/route`, {
          routeGroup: group,
          fixedUpstreamId: fixed || null,
        })
      }
    >
      <label>
        可用路由组
        <select
          value={group}
          onChange={(e) => {
            setGroup(e.target.value);
            setFixed('');
          }}
        >
          {groups.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
      </label>
      <label>
        上游分配
        <select value={fixed} onChange={(e) => setFixed(e.target.value)}>
          <option value="">自动路由</option>
          {candidates.map((row) => (
            <option value={row.id} key={row.id}>
              {row.name}
            </option>
          ))}
        </select>
      </label>
      <p className="small muted">
        自动路由优先复用会话上游，额度耗尽时可切换到组内兼容密钥。固定上游时，此设备仅使用选中的密钥。
      </p>
    </EditDialog>
  );
}

export function PoolSettings({
  pool,
  reload,
  updated,
  children,
}: {
  pool: GatewayPool;
  reload: () => void;
  updated: () => void;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState<PoolUpstream | 'new'>();
  const [balance, setBalance] = useState<string>();
  const [standalone, setStandalone] = useState<KeyAccount>();
  const accounts = new Map(pool.accounts?.map((a) => [a.id, a]));
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [recovering, setRecovering] = useState<string>();
  async function recover(row: PoolUpstream) {
    setRecovering(row.id);
    setError('');
    setFeedback('');
    try {
      await post(`${base}/upstreams/${encodeURIComponent(row.id)}/recover`);
      setFeedback(`已恢复「${row.name}」的路由状态。`);
      reload();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setRecovering(undefined);
    }
  }
  return (
    <>
      <section className="panel openai-gateway-panel">
        <div className="gateway-pool-heading">
          <h2>上游密钥池</h2>
          <button className="button" onClick={() => setEditing('new')}>
            添加上游密钥
          </button>
        </div>
        {pool.upstreams.length ? (
          <ul className="gateway-pool-list">
            {pool.upstreams.map((row) => {
              const account = accounts.get(row.id);
              return (
                <li key={row.id}>
                  <div>
                    <strong>{row.name}</strong>{' '}
                    <span className="small muted">
                      {statusLabel(row.enabled ? row.state : 'disabled')}
                    </span>
                    <p className="small muted">
                      <code>{row.maskedKey}</code> · #{row.id.slice(0, 8)} ·{' '}
                      {row.legacyOnly ? '旧设备专用' : `路由组 ${row.routeGroup}`} · 权重{' '}
                      {row.weight}
                    </p>
                    <p className="small muted">
                      {[row.organization, row.project, row.region].filter(Boolean).join(' / ') ||
                        '归属未填写'}{' '}
                      ·{' '}
                      {row.monthlyBudgetUsd === null
                        ? '无月预算'
                        : `月预算 ${usd(row.monthlyBudgetUsd)}（${row.budgetMode === 'enforce' ? '停止分配' : '仅提醒'}）`}
                    </p>
                    {account && (
                      <>
                        <p className="small">
                          本月已计 {cost(account.monthCalls, account.monthCostUsd)}
                          {account.remainingBudgetUsd !== null &&
                            ` · 剩余预算 ${usd(account.remainingBudgetUsd)}`}
                          {account.estimatedRemainingUsd !== null &&
                            ` · 估算余额 ${usd(account.estimatedRemainingUsd)}`}
                        </p>
                        <p className="small muted">
                          累计 {count(account.lifetimeCalls)} 次 ·{' '}
                          {cost(account.lifetimeCalls, account.lifetimeCostUsd)}
                          {account.lifetimeIncompleteCalls > 0 &&
                            ` · ${count(account.lifetimeIncompleteCalls)} 次费用不完整`}
                          {account.lastUsedAt &&
                            ` · 最近出站 ${new Date(account.lastUsedAt).toLocaleString()}`}
                        </p>
                      </>
                    )}
                    {row.cooldownUntil !== null && row.state === 'cooldown' && (
                      <p className="small muted">
                        冷却至 {new Date(row.cooldownUntil).toLocaleString()}
                      </p>
                    )}
                  </div>
                  <div className="gateway-pool-actions">
                    <button
                      className="button"
                      aria-label={`编辑 ${row.name}`}
                      onClick={() => setEditing(row)}
                    >
                      编辑
                    </button>
                    {account && !row.organization && (
                      <button
                        className="button"
                        aria-label={`设置 ${row.name} 的起算余额`}
                        onClick={() => setStandalone(account)}
                      >
                        {account.balanceUsd === null ? '设置起算余额' : '更新起算余额'}
                      </button>
                    )}
                    {row.state !== 'ready' && (
                      <button
                        className="button"
                        disabled={!!recovering}
                        aria-label={`恢复 ${row.name}`}
                        onClick={() => void recover(row)}
                      >
                        恢复路由
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          children
        )}
        <ErrorNote text={error} />
        {feedback && (
          <p className="small" role="status">
            {feedback}
          </p>
        )}
      </section>
      <section className="panel openai-gateway-panel">
        <div className="gateway-pool-heading">
          <h2>本地账本</h2>
          <button className="button" onClick={() => setBalance('')}>
            记录组织余额
          </button>
        </div>
        <p className="small muted">
          同一组织的密钥共享一份余额。估算仅覆盖经此网关转发且能计价的用量。
        </p>
        {pool.balances.length > 0 && (
          <ul className="gateway-pool-list">
            {pool.balances.map((row) => (
              <li key={row.organization}>
                <div>
                  <strong>{row.organization}</strong>
                  <p className="small muted">
                    已确认 {usd(row.balanceUsd)} · {new Date(row.confirmedAt).toLocaleString()}
                  </p>
                </div>
                <button
                  className="button"
                  aria-label={`更新 ${row.organization} 余额`}
                  onClick={() => setBalance(row.organization)}
                >
                  更新余额
                </button>
              </li>
            ))}
          </ul>
        )}
        {pool.balanceHistory?.length > 0 && (
          <details className="gateway-pool-prices">
            <summary>查看最近余额记录</summary>
            <ul className="gateway-pool-list">
              {pool.balanceHistory.map((entry) => (
                <li key={JSON.stringify([entry.organization, entry.confirmedAt])}>
                  <strong>{entry.organization}</strong>
                  <span>
                    {usd(entry.balanceUsd)} · {new Date(entry.confirmedAt).toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}

        <PriceSettings />
      </section>
      {editing && (
        <UpstreamDialog
          current={editing === 'new' ? undefined : editing}
          saved={() => {
            reload();
            updated();
            setFeedback('上游配置已保存。');
            setError('');
          }}
          close={() => setEditing(undefined)}
        />
      )}
      {standalone && (
        <KeyBalanceDialog
          account={standalone}
          saved={reload}
          close={() => setStandalone(undefined)}
        />
      )}
      {balance !== undefined && (
        <BalanceDialog
          organization={balance}
          pool={pool}
          saved={reload}
          close={() => setBalance(undefined)}
        />
      )}
    </>
  );
}
