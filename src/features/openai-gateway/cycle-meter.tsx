import { BadgeCheck, Server } from 'lucide-react';
import type { KeyAccount, UpstreamSource } from './pool-types';
import { accountStatus, budgetLabel, cost, resetLabel, statusLabel, usd } from './pool-format';
import './cycle-meter.css';

export function SourceTag({ source }: { source: UpstreamSource }) {
  const official = source === 'official';
  const Icon = official ? BadgeCheck : Server;
  return (
    <span className="gateway-source-tag" data-source={source}>
      <Icon size={13} aria-hidden="true" />
      {official ? '官方' : '自定义'}
    </span>
  );
}

export function KeyStatus({ account }: { account: KeyAccount }) {
  const state = accountStatus(account);
  return (
    <span className="gateway-key-status" data-state={state}>
      {statusLabel(state)}
    </span>
  );
}

export function CycleMeter({
  account,
  compact = false,
}: {
  account: KeyAccount;
  compact?: boolean;
}) {
  const { budgetUsd, remainingBudgetUsd, monthCostUsd, monthCalls } = account;
  const spent = cost(monthCalls, monthCostUsd);
  const remaining = remainingBudgetUsd;
  const percent =
    !budgetUsd || remaining === null
      ? 0
      : Math.min(100, Math.max(0, (remaining / budgetUsd) * 100));
  const current = resetLabel(account);
  return (
    <div className="gateway-cycle-meter">
      {budgetUsd !== null && remaining !== null ? (
        <>
          <div className="gateway-cycle-prices">
            <span>
              {remaining < 0 ? '超出预算' : '剩余预算'} <strong>{usd(Math.abs(remaining))}</strong>
            </span>
            <span>共 {usd(budgetUsd)}</span>
          </div>
          <div
            className="gateway-cycle-track"
            role="meter"
            aria-label="剩余预算"
            data-limit={remaining <= 0}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(percent * 100) / 100}
            aria-valuetext={`剩余 ${usd(Math.max(0, remaining))}，预算 ${usd(budgetUsd)}`}
          >
            <span style={{ width: percent + '%' }} />
          </div>
        </>
      ) : (
        <div className="gateway-cycle-prices">
          <span>
            本期已计 <strong>{spent}</strong>
          </span>
          <span>未设预算</span>
        </div>
      )}
      {!compact && (
        <>
          {budgetUsd !== null && (
            <div className="gateway-cycle-prices">
              <span>本期已计 {spent}</span>
              <span>{budgetLabel(account.budgetMode)}</span>
            </div>
          )}
          {current && <span>下次重置 {current}</span>}
        </>
      )}
    </div>
  );
}
