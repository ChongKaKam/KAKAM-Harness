import { useState, type ReactNode } from 'react';
import { CalendarDays, Plus, RefreshCw } from 'lucide-react';
import { SegmentedControl } from '../../client/segmented-control';
import { SourceTag } from './cycle-meter';
import { UpstreamCard } from './upstream-card';
import { api, patch, post } from '../../client/api';
import { ErrorNote } from '../../client/components';
import {
  officialBaseUrl,
  type GatewayPool,
  type PoolUpstream,
  type UpstreamSource,
  type KeyAccount,
} from './pool-types';
import { poolAdminPath as base, fieldText as text, optionalNumber, EditDialog } from './pool-form';
import { PriceSettings } from './pool-billing';
import { accountStatus, usd } from './pool-format';

function UpstreamDialog({
  current,
  close,
  saved,
}: {
  current?: PoolUpstream;
  close: () => void;
  saved: () => void;
}) {
  const [source, setSource] = useState<UpstreamSource>(current?.source ?? 'official');
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? '');
  const custom = source === 'custom';
  const targetChanged =
    !!current && custom && baseUrl.trim().replace(/\/+$/, '') !== current.baseUrl;
  const [hasBudget, setHasBudget] = useState(current?.monthlyBudgetUsd != null);
  const [resetDay, setResetDay] = useState(current ? String(current.resetDay ?? '') : '1');
  const [mode, setMode] = useState(
    current?.budgetMode === 'warn' && current.monthlyBudgetUsd === null
      ? 'metered'
      : (current?.budgetMode ?? 'metered'),
  );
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
    if (custom && new URL(baseUrl.trim()).href.replace(/\/+$/, '') === officialBaseUrl)
      throw new Error('此地址属于 OpenAI 官方，请选择官方上游。');
    if (targetChanged && !apiKey) throw new Error('更换地址时请输入对应的新 API Key。');
    const body = {
      name: text(form, 'name'),
      baseUrl: custom ? baseUrl.trim() : officialBaseUrl,
      ...(apiKey && { apiKey }),
      organization: text(form, 'organization'),
      project: text(form, 'project'),
      region: text(form, 'region'),
      routeGroup: text(form, 'routeGroup'),
      models: [...new Set(models.split(/[，,\s]+/).filter(Boolean))],
      weight: Number(text(form, 'weight')),
      monthlyBudgetUsd: optionalNumber(form, 'budget'),
      budgetMode: mode,
      resetDay: resetDay ? Number(resetDay) : null,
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
      {current ? (
        <div className="gateway-source-name">
          <SourceTag source={source} />
          <span className="small muted">
            {custom ? '兼容 OpenAI API 的服务' : 'OpenAI · ' + officialBaseUrl}
          </span>
        </div>
      ) : (
        <SegmentedControl
          label="上游来源"
          options={
            [
              { value: 'official', label: 'OpenAI 官方' },
              { value: 'custom', label: '自定义' },
            ] as const
          }
          value={source}
          onChange={setSource}
        />
      )}
      <label>
        上游名称
        <input
          name="name"
          maxLength={80}
          required
          defaultValue={current?.name}
          placeholder={custom ? '例如：团队服务' : '例如：日常开发'}
        />
      </label>
      {custom && (
        <>
          <label>
            Base URL
            <input
              type="url"
              name="baseUrl"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setProbe(undefined);
                setTestError('');
              }}
              placeholder="https://api.example.com/v1"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              maxLength={2048}
              required
            />
          </label>
          <p className="small muted">
            {targetChanged
              ? '修改地址会影响已授权的设备。请使用新地址对应的密钥，原地址的加密历史无法迁移。'
              : '填写公网 HTTPS 接口前缀，保留版本路径，省略 /responses。Codex 需要上游支持 Responses，且接受 Bearer 鉴权。'}
          </p>
        </>
      )}
      <label>
        {custom
          ? current && !targetChanged
            ? '替换 API Key（留空沿用）'
            : 'API Key'
          : current
            ? '替换 OpenAI 密钥（留空沿用）'
            : 'OpenAI 密钥'}
        <input
          key={source}
          name="apiKey"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          maxLength={4096}
          required={!current || targetChanged}
        />
      </label>
      {current && (
        <p className="small muted">
          替换密钥会保留历史支出与月预算。{!current.organization && '独立起算余额需重新设置。'}
        </p>
      )}
      {custom && (
        <p className="small muted">
          只授权可信服务。请求内容会发送到此地址。同名模型共用 Drift 的估算费率。
        </p>
      )}
      <section className="gateway-cycle-editor">
        <h3>
          <CalendarDays size={16} aria-hidden="true" />
          每月额度
        </h3>
        <div className="gateway-pool-pair">
          <label>
            月预算（USD）
            <input
              name="budget"
              onChange={(e) => setHasBudget(e.currentTarget.value !== '')}
              type="number"
              step="0.000001"
              min="0"
              max="1000000000"
              defaultValue={current?.monthlyBudgetUsd ?? ''}
              placeholder="留空不限额"
            />
          </label>
          <label>
            每月重置日
            <select value={resetDay} onChange={(event) => setResetDay(event.target.value)}>
              <option value="">按自然月（UTC）</option>
              {Array.from({ length: 31 }, (_, i) => (
                <option key={i} value={i + 1}>
                  每月 {i + 1} 日
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="small muted">
          {resetDay
            ? '北京时间 00:00 更新本地额度，短月取当月最后一天。上游报耗尽后，下一周期重新尝试。'
            : '按 UTC 每月 1 日更新本地预算。上游报耗尽后需手动恢复路由。'}
        </p>
        {hasBudget && (
          <>
            <label>
              预算用尽时
              <select
                name="mode"
                value={mode}
                onChange={(e) => setMode(e.target.value as PoolUpstream['budgetMode'])}
              >
                <option value="metered">按预估切换</option>
                <option value="enforce">严格限额</option>
                <option value="warn">仅提醒</option>
              </select>
            </label>
            <p className="small muted">
              {mode === 'metered'
                ? '剩余预算不足以覆盖下一笔预估时，跳过此 Key。实际支出可能超出预估。'
                : mode === 'enforce'
                  ? '按保守上限预留。无法确定费用上限的请求也会跳过此 Key，包括部分 Codex 工具和加密历史。'
                  : '超过本地预算仍可继续使用，直到上游报告额度耗尽。'}
              {mode !== 'warn' &&
                ' 缺少模型费率也会跳过此 Key。可在「本地账本 → 模型计价费率」补充。'}
            </p>
          </>
        )}
      </section>
      <h3 className="gateway-config-heading">权限与分配</h3>
      <div className="gateway-pool-pair">
        {!custom && (
          <>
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
          </>
        )}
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
      <p className="small muted">主备顺序只使用设备选中的同组密钥。新增后请到「设备路由」配置。</p>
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
      {custom && (
        <p className="small muted">若上游不提供 /models，可手动填入模型 ID 供设备发现和调用。</p>
      )}
      {current && (
        <div className="gateway-pool-probe">
          <button
            type="button"
            className="button"
            onClick={() => void test()}
            disabled={testing || targetChanged}
          >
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
        填写你在服务商处查到的余额和时间。例如当时还有 $100，之后通过 Drift 花了 $12，估算余额就是
        $88。转发中的请求会暂扣预留金额。
      </p>
      <p className="small muted">
        Drift 不会查询服务商余额。需要按额度切换上游时，请在「编辑 → 每月额度」设置月预算。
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
            留空从保存时起算。该估算跨月保留，只供参考。充值或在其他地方使用密钥后，请在这里更新余额。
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
  const [standalone, setStandalone] = useState<KeyAccount>();
  const accounts = new Map(pool.accounts?.map((a) => [a.id, a]));
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [recovering, setRecovering] = useState<string>();
  const available = pool.accounts.filter((row) => accountStatus(row) === 'ready').length;
  const exhausted = pool.accounts.filter((row) => accountStatus(row) === 'exhausted').length;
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
      <section className="gateway-keys-section" aria-label="上游密钥池">
        <div className="gateway-pool-heading">
          <div>
            <h2>上游密钥池</h2>
            {pool.upstreams.length > 0 && (
              <p className="small muted">
                {available} / {pool.upstreams.length} 可用
                {exhausted > 0 && ` · ${exhausted} 把上游额度耗尽`}
              </p>
            )}
          </div>
          <div className="gateway-pool-actions">
            <button
              className="button"
              onClick={reload}
              aria-label="刷新上游状态"
              title="刷新上游状态"
            >
              <RefreshCw size={16} aria-hidden="true" />
            </button>
            <button className="button primary" onClick={() => setEditing('new')}>
              <Plus size={16} aria-hidden="true" />
              添加上游密钥
            </button>
          </div>
        </div>
        {pool.upstreams.length ? (
          <ul className="gateway-upstream-grid">
            {pool.upstreams.map((row) => (
              <UpstreamCard
                key={row.id}
                row={row}
                account={accounts.get(row.id)}
                edit={() => setEditing(row)}
                balance={setStandalone}
                recover={() => void recover(row)}
                recovering={recovering}
              />
            ))}
          </ul>
        ) : (
          <div className="panel openai-gateway-panel">{children}</div>
        )}
        <ErrorNote text={error} />
        {feedback && (
          <p className="small" role="status">
            {feedback}
          </p>
        )}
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
    </>
  );
}

export function LedgerSettings({ pool, reload }: { pool: GatewayPool; reload: () => void }) {
  const [balance, setBalance] = useState<string>();
  return (
    <>
      <section className="panel openai-gateway-panel">
        <div className="gateway-pool-heading">
          <h2>本地账本</h2>
          <button className="button" onClick={() => setBalance('')}>
            记录组织余额
          </button>
        </div>
        <p className="small muted">
          组织余额按已确认的金额持续扣减，不随本地月预算重置。估算仅覆盖本网关能计价的用量。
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
