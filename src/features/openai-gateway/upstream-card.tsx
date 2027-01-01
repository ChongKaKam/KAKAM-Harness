import { useId, useState } from 'react';
import { ChevronDown, Pencil } from 'lucide-react';
import { CycleMeter, KeyStatus, SourceTag } from './cycle-meter';
import { budgetLabel, cost, count, resetLabel, usd } from './pool-format';
import type { KeyAccount, PoolUpstream } from './pool-types';

export function UpstreamCard({
  row,
  account,
  edit,
  balance,
  recover,
  recovering,
}: {
  row: PoolUpstream;
  account?: KeyAccount;
  edit: () => void;
  balance: (account: KeyAccount) => void;
  recover: () => void;
  recovering?: string;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const reset = account && resetLabel(account);
  const canRecover = row.enabled && row.state !== 'ready';
  const showReset = reset && (account.budgetUsd !== null || row.resetDay !== null);
  return (
    <li className="panel gateway-upstream" aria-label={row.name}>
      <div className="gateway-upstream-title">
        <div className="gateway-source-name">
          <h3>{row.name}</h3>
          <SourceTag source={row.source} />
        </div>
        {account && <KeyStatus account={account} />}
      </div>
      {account && <CycleMeter account={account} compact />}
      <div className="gateway-card-footer">
        <span className="small muted" title={reset || undefined}>
          {showReset ? reset.split(' ')[0] + ' 重置' : '自然月 · UTC'}
        </span>
        <div className="gateway-card-controls">
          {canRecover && (
            <button
              className="gateway-card-action"
              type="button"
              disabled={!!recovering}
              aria-label={`恢复 ${row.name}`}
              onClick={recover}
            >
              {recovering === row.id ? '恢复中…' : '恢复路由'}
            </button>
          )}
          <button
            className="gateway-card-action"
            type="button"
            aria-controls={detailId}
            aria-label={`${row.name} 的详情`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            详情 <ChevronDown size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            title="编辑上游"
            aria-label={`编辑 ${row.name}`}
            onClick={edit}
          >
            <Pencil size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div id={detailId} hidden={!open}>
        {open && (
          <div className="gateway-cycle-detail small">
            {row.state === 'exhausted' && (
              <p className="gateway-account-alert">
                {!row.resetDay
                  ? '已跳过。确认上游可用后，请恢复路由。'
                  : row.organization
                    ? '已跳过。共用额度的密钥全部重置后再尝试，也可手动恢复。'
                    : '已跳过。下次重置后再尝试，也可手动恢复。'}
              </p>
            )}
            {row.cooldownUntil !== null && row.state === 'cooldown' && (
              <p>冷却至 {new Date(row.cooldownUntil).toLocaleString()}</p>
            )}
            <dl>
              <div>
                <dt>Base URL</dt>
                <dd>{row.baseUrl}</dd>
              </div>
              <div>
                <dt>密钥</dt>
                <dd>
                  {row.maskedKey} · #{row.id.slice(0, 8)}
                </dd>
              </div>
              <div>
                <dt>分配</dt>
                <dd>
                  {row.legacyOnly ? '旧设备专用' : `路由组 ${row.routeGroup} · 权重 ${row.weight}`}
                </dd>
              </div>
              {(row.organization || row.project || row.region) && (
                <div>
                  <dt>归属</dt>
                  <dd>{[row.organization, row.project, row.region].filter(Boolean).join(' / ')}</dd>
                </div>
              )}
              <div>
                <dt>可用模型</dt>
                <dd>{row.models.length ? row.models.join('、') : '上游提供的全部模型'}</dd>
              </div>
              {reset && (
                <div>
                  <dt>下次重置</dt>
                  <dd>{reset}</dd>
                </div>
              )}
              {row.monthlyBudgetUsd !== null && (
                <div>
                  <dt>预算策略</dt>
                  <dd>{budgetLabel(row.budgetMode)}</dd>
                </div>
              )}
              {account && (
                <>
                  <div>
                    <dt>本期</dt>
                    <dd>
                      {count(account.monthCalls)} 次 ·{' '}
                      {cost(account.monthCalls, account.monthCostUsd)}
                    </dd>
                  </div>
                  <div>
                    <dt>累计</dt>
                    <dd>
                      {count(account.lifetimeCalls)} 次 ·{' '}
                      {cost(account.lifetimeCalls, account.lifetimeCostUsd)}
                      {account.lifetimeIncompleteCalls > 0 &&
                        ` · ${count(account.lifetimeIncompleteCalls)} 次费用不完整`}
                    </dd>
                  </div>
                  {account.reservedUsd > 0 && (
                    <div>
                      <dt>在途预留</dt>
                      <dd>{usd(account.reservedUsd)}</dd>
                    </div>
                  )}
                  {account.estimatedRemainingUsd !== null && (
                    <div>
                      <dt>独立余额</dt>
                      <dd>估算余额 {usd(account.estimatedRemainingUsd)} · 仅供参考</dd>
                    </div>
                  )}
                  {account.organizationRemainingUsd != null && (
                    <div>
                      <dt>组织余额</dt>
                      <dd>估算 {usd(account.organizationRemainingUsd)}</dd>
                    </div>
                  )}
                  <div>
                    <dt>最近出站</dt>
                    <dd>
                      {account.lastUsedAt
                        ? new Date(account.lastUsedAt).toLocaleString()
                        : '暂无记录'}
                    </dd>
                  </div>
                </>
              )}
            </dl>
            {account && !row.organization && (
              <button
                type="button"
                className="button"
                aria-label={`设置 ${row.name} 的起算余额`}
                onClick={() => balance(account)}
              >
                {account.balanceUsd === null ? '记录起算余额' : '更新起算余额'}
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
