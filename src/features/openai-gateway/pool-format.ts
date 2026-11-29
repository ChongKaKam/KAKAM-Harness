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

const statuses: Record<string, string> = {
  ready: '可用',
  exhausted: '额度耗尽',
  invalid: '密钥失效',
  cooldown: '冷却中',
  disabled: '已停用',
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
