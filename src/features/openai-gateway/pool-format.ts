import type { KeyAccount } from './pool-types';

const money = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'narrowSymbol',
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export function usd(amount: number | null) {
  return amount === null ? '—' : money.format(amount);
}

export function cost(calls: number, value: number | null) {
  if (!calls) return usd(0);
  return value === null ? '金额未知' : usd(value);
}

const statuses: Record<string, string> = {
  ready: '可用',
  exhausted: '上游额度耗尽',
  invalid: '密钥失效',
  cooldown: '冷却中',
  disabled: '已停用',
  budget: '本期额度已用完',
  balance: '组织可用余额不足',
  stale: '组织余额过期，已暂停',
};
export function statusLabel(state: string) {
  return statuses[state] ?? state;
}

const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
export const count = (value: number | null) => (value === null ? '—' : numbers.format(value));
export const percent = (value: number | null) => (value === null ? '—' : count(value) + '%');
export function duration(ms: number | null) {
  if (ms === null) return '—';
  return ms < 1000 ? count(Math.round(ms)) + ' 毫秒' : count(ms / 1000) + ' 秒';
}

export function accountStatus(account: KeyAccount) {
  if (account.status !== 'ready') return account.status;
  if (account.organizationPaused) return 'stale';
  if (account.organizationRemainingUsd != null && account.organizationRemainingUsd <= 0)
    return 'balance';
  if (
    account.budgetMode !== 'warn' &&
    account.remainingBudgetUsd != null &&
    account.remainingBudgetUsd <= 0
  )
    return 'budget';
  return 'ready';
}

export function budgetLabel(mode: KeyAccount['budgetMode']) {
  return mode === 'warn' ? '仅提醒' : mode === 'enforce' ? '严格限额' : '按预估切换';
}

export function resetLabel(account: KeyAccount) {
  if (!account.nextResetAt) return '';
  const date = new Date(account.nextResetAt).toLocaleDateString('zh-CN', {
    month: 'long',
    day: 'numeric',
    timeZone: account.resetDay == null ? 'UTC' : 'Asia/Shanghai',
  });
  return date + (account.resetDay == null ? ' 00:00 UTC' : ' 00:00 北京时间');
}
