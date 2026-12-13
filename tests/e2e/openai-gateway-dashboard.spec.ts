import { expect, test } from '@playwright/test';
import type {
  GatewayDashboard,
  GatewayDashboardMetrics,
  GatewayDashboardDays,
} from '../../src/features/openai-gateway/dashboard-types';
import { useFixtureSession } from '../e2e-session';

const empty: GatewayDashboardMetrics = {
  calls: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  successRate: null,
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  tokenSamples: 0,
  cachedInputTokens: null,
  cacheSampleInputTokens: null,
  cacheSamples: 0,
  cacheHitRate: null,
  averageDurationMs: null,
  durationSamples: 0,
};
const measured: GatewayDashboardMetrics = {
  calls: 4,
  succeeded: 3,
  failed: 1,
  cancelled: 0,
  successRate: 75,
  inputTokens: 1000,
  outputTokens: 120,
  totalTokens: 1120,
  tokenSamples: 4,
  cachedInputTokens: 720,
  cacheSampleInputTokens: 1000,
  cacheSamples: 4,
  cacheHitRate: 72,
  averageDurationMs: 2000,
  durationSamples: 3,
};

function fixture(days: GatewayDashboardDays): GatewayDashboard {
  const hourly = days === 1;
  const hourlyStamp = '2026-11-29 15:00';
  const daily = hourly
    ? [{ day: hourlyStamp, ...measured }]
    : Array.from({ length: days }, (_, i) => {
        const date = new Date();
        const daysAgo = days - i - 1;
        date.setUTCDate(date.getUTCDate() - daysAgo);
        return { day: date.toISOString().slice(0, 10), ...(daysAgo === 10 ? measured : empty) };
      });
  if (days === 7) return { days, totals: empty, daily };
  const upstream = {
    id: 'upstream-a',
    name: '测试上游',
    organization: 'org-report',
    project: 'project-report',
    routeGroup: 'test',
    unknownCalls: 0,
    rejectedCalls: 0,
    monthCostUsd: 0.125,
    status: 'exhausted',
    ...measured,
    cacheHits: 3,
    cacheRequestRate: 75,
    costUsd: 0.125,
    estimatedInputTokens: 1200,
    manualCalls: 0,
    pricedCalls: 3,
    partialCalls: 1,
    budgetUsd: 1,
    remainingBudgetUsd: 0,
    reservedUsd: 0,
    lastUsedAt: null,
    rateLimited: 0,
    failovers: 1,
  };
  const group = {
    id: upstream.id,
    key: 'fixture',
    name: '测试机器',
    calls: 4,
    succeeded: 3,
    costUsd: 0.125,
  };
  return {
    days,
    granularity: hourly ? 'hour' : 'day',
    totals: measured,
    daily,
    pool: {
      organizations: [
        {
          organization: 'org-one',
          keys: 1,
          projects: 1,
          calls: 3,
          unreviewedCalls: 1,
          costUsd: 0.1,
        },
        {
          organization: 'org-two',
          keys: 1,
          projects: 1,
          calls: 1,
          unreviewedCalls: 0,
          costUsd: 0.025,
        },
      ],
      billing: { costUsd: 0.125, unreviewedCalls: 1, reservedUsd: 0.05, pendingCalls: 0 },
      granularity: hourly ? 'hour' : 'day',
      keys: [upstream],
      logicalRequests: 3,
      logicalSucceeded: 3,
      failovers: 1,
      unattributedCalls: 0,
      balances: [],
      daily: hourly
        ? [
            {
              id: upstream.id,
              day: hourlyStamp,
              calls: 4,
              succeeded: 3,
              costUsd: 0.125,
              cacheHitRate: 72,
            },
          ]
        : [],
      models: [],
      devices: [group],
      reasons: [{ id: upstream.id, reason: 'insufficient_quota', calls: 1 }],
    },
  };
}

test('gateway dashboard opens from usage, changes period and handles empty and measured days', async ({
  page,
}) => {
  await useFixtureSession(page);
  let requests = 0;
  await page.route('**/api/admin/openai-gateway/dashboard?*', (route) => {
    requests++;
    const days = Number(
      new URL(route.request().url()).searchParams.get('days'),
    ) as GatewayDashboardDays;
    return route.fulfill({ json: fixture(days) });
  });
  await page.goto('/#/usage');
  await page.getByLabel('统计时间范围').selectOption('90');
  expect(requests).toBe(0);
  await page.getByRole('radio', { name: 'OpenAI 转发看板' }).click();
  await expect(page.getByRole('heading', { name: 'OpenAI 转发看板', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '这段时间没有转发调用' })).toBeVisible();
  await page.getByRole('combobox', { name: '看板时间范围' }).selectOption('30');
  const billing = page.getByRole('region', { name: '转发费用' });
  await expect(billing.getByText('$0.125', { exact: true })).toBeVisible();
  await expect(billing.getByText('1 笔')).toBeVisible();
  for (const [metric, value] of [
    ['缓存命中率', '72%'],
    ['调用成功率', '75%'],
    ['平均返回时间', '2 秒'],
    ['Token 消耗', '1,120'],
  ]) {
    const card = page
      .locator('.gateway-dashboard-metric')
      .filter({ has: page.getByText(metric, { exact: true }) });
    await expect(card.getByText(value, { exact: true })).toBeVisible();
  }
  await page.getByRole('combobox', { name: '趋势指标' }).selectOption('cacheHitRate');
  await page.getByText('查看逐日明细', { exact: true }).click();
  const detail = page.getByRole('table', { name: '转发调用逐日明细' });
  const measuredDay = fixture(30).daily.find((day) => day.calls > 0)!;
  const measuredRow = detail.getByRole('row').filter({
    has: page.getByRole('rowheader', { name: measuredDay.day }),
  });
  await expect(measuredRow.getByRole('cell', { name: '72%', exact: true })).toBeVisible();
  const previous = requests;
  const refresh = page.getByRole('button', { name: '刷新', exact: true });
  await refresh.click();
  await expect.poll(() => requests).toBeGreaterThan(previous);
  await expect(refresh).toBeEnabled();
  await expect(page.getByRole('combobox', { name: '趋势指标' })).toHaveValue('cacheHitRate');
  await expect(measuredRow.getByRole('cell', { name: '72%', exact: true })).toBeVisible();
  const pool = page.getByRole('region', { name: '上游密钥报表' });
  await expect(
    pool
      .getByRole('table', { name: '按出站组织汇总' })
      .getByRole('row')
      .filter({ hasText: 'org-two' }),
  ).toContainText('$0.025');
  await expect(pool.getByText(/本月预算已用完/)).toBeVisible();
  await pool.getByText('测试上游', { exact: true }).click();
  await expect(pool.getByText('3 / 4 次有报告')).toBeVisible();
  await expect(pool.getByRole('rowheader', { name: '上游额度耗尽' })).toBeVisible();
  await expect(pool.getByRole('rowheader', { name: '测试机器' })).toBeVisible();
  const overflows = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  );
  expect(overflows).toBe(false);
  await page.getByRole('combobox', { name: '看板时间范围' }).selectOption('1');
  await expect(page.getByRole('heading', { name: '逐小时趋势 UTC' })).toBeVisible();
  await page.getByText('查看逐小时明细', { exact: true }).click();
  const hour = page.getByRole('table', { name: '转发调用逐小时明细' });
  await expect(hour.getByRole('rowheader', { name: '2026-11-29 15:00' })).toBeVisible();
  await pool.getByText('测试上游', { exact: true }).click();
  const keyHour = pool.getByRole('table', { name: '按小时统计（UTC）' });
  await expect(keyHour.getByRole('rowheader', { name: '2026-11-29 15:00' })).toBeVisible();
  await page.getByRole('radio', { name: '全部用量' }).click();
  await expect(page.getByRole('combobox', { name: '统计时间范围' })).toHaveValue('90');
  await page.getByRole('radio', { name: 'OpenAI 转发看板' }).click();
  await expect(page.getByRole('combobox', { name: '看板时间范围' })).toHaveValue('1');
  await expect(keyHour).toBeVisible();
});
