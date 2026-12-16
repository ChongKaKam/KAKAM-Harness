import { useEffect, useState, type FormEvent } from 'react';
import { AccountOverview } from './account-overview';
import { Activity, Clock3, Database, Hash, RefreshCw } from 'lucide-react';
import { api } from '../../client/api';
import { usePatternColors } from '../../client/color-pattern';
import { Empty, ErrorNote, Spinner, useLoad } from '../../client/components';
import type { GatewayDashboard } from './dashboard-types';
import { count, duration, percent, usd } from './pool-format';
import { PoolReport } from './pool-report';
import './dashboard.css';
import './report-table.css';

const trends = {
  calls: { title: '调用次数', format: count },
  cacheHitRate: { title: '缓存命中率', format: percent },
  successRate: { title: '调用成功率', format: percent },
  averageDurationMs: { title: '平均返回时间', format: duration },
  totalTokens: { title: 'Token 消耗', format: count },
};
type Trend = keyof typeof trends;

function PeriodTrend({ daily, granularity }: Pick<GatewayDashboard, 'daily' | 'granularity'>) {
  const [metric, setMetric] = useState<Trend>('calls');
  const colors = usePatternColors();
  const { format, title } = trends[metric];
  const values = daily.map((day) => day[metric]).filter((v) => v !== null);
  const maximum =
    metric === 'successRate' || metric === 'cacheHitRate' ? 100 : Math.max(1, ...values);
  const activeBuckets = daily.filter((day) => day.calls > 0).reverse();
  const hourly = granularity === 'hour';
  const trendTitle = hourly ? '逐小时趋势' : '每日趋势';
  const detailTitle = hourly ? '逐小时明细' : '逐日明细';

  return (
    <section className="panel gateway-dashboard-trend" aria-label={trendTitle}>
      <div className="gateway-dashboard-section-heading">
        <h2>
          {trendTitle} <small>UTC</small>
        </h2>
        <select
          aria-label="趋势指标"
          value={metric}
          onChange={(event) => setMetric(event.target.value as Trend)}
        >
          {Object.entries(trends).map(([key, option]) => (
            <option key={key} value={key}>
              {option.title}
            </option>
          ))}
        </select>
      </div>
      {values.length ? (
        <div aria-hidden="true" style={colors.style({ key: 'gateway-trend-' + metric })}>
          <div className="gateway-dashboard-chart">
            <div className="gateway-dashboard-axis">
              <span>{format(maximum)}</span>
              <span>0</span>
            </div>
            <div className="gateway-dashboard-bars" data-dense={daily.length > 30}>
              {daily.map((day) => {
                const value = day[metric];
                return (
                  <div
                    key={day.day}
                    className="gateway-dashboard-day"
                    title={day.day + ' · ' + title + ' ' + format(value)}
                  >
                    {value !== null && (
                      <span
                        className="gateway-dashboard-bar"
                        style={{ height: (value / maximum) * 100 + '%' }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="gateway-dashboard-dates">
            <span>{daily[0]?.day}</span>
            <span>{daily.at(-1)?.day}</span>
          </div>
        </div>
      ) : (
        <p className="gateway-dashboard-no-samples">所选时段缺少此指标的样本。</p>
      )}
      <details className="gateway-dashboard-history">
        <summary>查看{detailTitle}</summary>
        <div
          className="gateway-dashboard-scroll"
          role="region"
          aria-label={detailTitle}
          tabIndex={0}
        >
          <table aria-label={`转发调用${detailTitle}`}>
            <thead>
              <tr>
                {[
                  hourly ? '小时（UTC）' : '日期（UTC）',
                  '调用',
                  '成功率',
                  '缓存命中率',
                  '平均返回时间',
                  '总 Token',
                ].map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {activeBuckets.map((day) => (
                <tr key={day.day}>
                  <th scope="row">{day.day}</th>
                  <td>{count(day.calls)}</td>
                  <td>{percent(day.successRate)}</td>
                  <td>{percent(day.cacheHitRate)}</td>
                  <td>{duration(day.averageDurationMs)}</td>
                  <td>{count(day.totalTokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

function DashboardReport({ data, error, reload }: ReturnType<typeof useLoad<GatewayDashboard>>) {
  const colors = usePatternColors();
  if (error && !data)
    return (
      <div>
        <ErrorNote text={error} />
        <button type="button" className="button" onClick={reload}>
          重试
        </button>
      </div>
    );
  if (!data) return <Spinner />;
  const { totals, pool } = data;
  const billing = pool?.billing;
  const summary = pool && billing && (
    <>
      {error && <ErrorNote text={'刷新失败，保留上次数据。' + error} />}
      <section className="panel gateway-billing-summary" aria-label="转发费用">
        <dl className="gateway-key-metrics">
          <div>
            <dt>区间已记费用</dt>
            <dd>{usd(billing.costUsd)}</dd>
          </div>
          <div>
            <dt>区间费用不完整</dt>
            <dd>{count(billing.unreviewedCalls)} 笔</dd>
          </div>
          <div>
            <dt>本月在途预留</dt>
            <dd>{usd(billing.reservedUsd)}</dd>
          </div>
          <div>
            <dt>正在转发</dt>
            <dd>{count(billing.pendingCalls)} 次</dd>
          </div>
        </dl>
        <p className="small muted">
          根据上游返回的用量自动计价（USD）。缺报金额和在途预留不算作支出。可用月预算按 UTC
          自然月计算，与 OpenAI 账户余额分开。
        </p>
        {pool.unattributedCalls > 0 && (
          <p className="small muted">
            区间内另有 {count(pool.unattributedCalls)} 次旧版调用未记录上游，仅计入用量统计。
          </p>
        )}
        {pool.billing.uncertainUsd > 0 && (
          <p className="small muted">
            本月缺报部分的参考值取自原始预留，可能高于或低于实际消费。强制预算和组织额度会为此保留余量。
          </p>
        )}
      </section>
      <AccountOverview pool={pool} />
    </>
  );
  if (!totals.calls)
    return (
      <>
        {summary}
        <Empty title="这段时间没有转发调用">
          试试更长的时间范围，或查看设备 Key 的接入记录。仍在转发的请求结束后自动计入区间。
        </Empty>
        {data.pool && <PoolReport pool={data.pool} />}
      </>
    );

  const cards = [
    {
      label: '缓存命中率',
      value: percent(totals.cacheHitRate),
      detail: `缓存已上报 ${count(totals.cacheSamples)} / ${count(totals.calls)} 次`,
      icon: Database,
    },
    {
      label: '调用成功率',
      value: percent(totals.successRate),
      detail: `${count(totals.succeeded)} / ${count(totals.calls)} 次成功`,
      icon: Activity,
    },
    {
      label: '平均返回时间',
      value: duration(totals.averageDurationMs),
      detail: `${count(totals.durationSamples)} / ${count(totals.succeeded)} 次成功调用有计时`,
      icon: Clock3,
    },
    {
      label: 'Token 消耗',
      value: count(totals.totalTokens),
      detail: `总量已上报 ${count(totals.tokenSamples)} / ${count(totals.calls)} 次`,
      icon: Hash,
    },
  ];
  return (
    <>
      {summary}
      <dl className="gateway-dashboard-metrics">
        {cards.map(({ label, value, detail, icon: Icon }, index) => (
          <div
            className="panel gateway-dashboard-metric"
            key={label}
            style={colors.style({ key: 'gateway-overview', index: index * 2 })}
          >
            <dt>
              <span className="gateway-dashboard-metric-icon">
                <Icon size={16} aria-hidden="true" />
              </span>
              {label}
            </dt>
            <dd>{value}</dd>
            <dd className="gateway-dashboard-caption">{detail}</dd>
          </div>
        ))}
      </dl>
      <div className="gateway-dashboard-body">
        <PeriodTrend daily={data.daily} granularity={data.granularity} />
        <section className="panel gateway-dashboard-breakdown" aria-label="转发明细">
          <h2>Token 明细</h2>
          <dl>
            <div>
              <dt>输入 Token</dt>
              <dd>{count(totals.inputTokens)}</dd>
            </div>
            <div>
              <dt>其中缓存命中</dt>
              <dd>{count(totals.cachedInputTokens)}</dd>
            </div>
            <div>
              <dt>输出 Token</dt>
              <dd>{count(totals.outputTokens)}</dd>
            </div>
          </dl>
          <h2>调用结果</h2>
          <dl>
            <div>
              <dt>成功</dt>
              <dd>{count(totals.succeeded)}</dd>
            </div>
            <div>
              <dt>失败</dt>
              <dd>{count(totals.failed)}</dd>
            </div>
            <div>
              <dt>已取消</dt>
              <dd>{count(totals.cancelled)}</dd>
            </div>
          </dl>
        </section>
      </div>
      <p className="gateway-dashboard-note">
        缓存命中率按有缓存明细的调用计算，等于命中的输入 Token 除以这些调用的输入
        Token。平均返回时间从转发开始计至成功响应结束，包含流式输出。缺少数据的指标显示为「—」。
      </p>
      {data.pool && <PoolReport pool={data.pool} />}
    </>
  );
}

export function GatewayDashboardPanel() {
  const [range, setRange] = useState('30');
  const [revision, setRevision] = useState(0);
  const [custom, setCustom] = useState<{ from: string; until: string }>();
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
  const [from, setFrom] = useState(weekAgo);
  const [until, setUntil] = useState(today);
  function applyPeriod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCustom({ from, until });
  }
  const query =
    range === 'custom' ? custom && new URLSearchParams(custom).toString() : `days=${range}`;
  useEffect(() => {
    if (!query) return;
    const refresh = () => {
      if (!document.hidden) setRevision((n) => n + 1);
    };
    const timer = window.setInterval(refresh, 20_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [query]);
  return (
    <div className="gateway-dashboard">
      <div className="gateway-dashboard-toolbar">
        <label className="usage-filter">
          时间范围
          <select
            aria-label="看板时间范围"
            value={range}
            onChange={(e) => setRange(e.target.value)}
          >
            <option value="1">最近 24 小时</option>
            {[7, 30, 90].map((n) => (
              <option value={n} key={n}>
                最近 {n} 天
              </option>
            ))}
            <option value="custom">自选区间（UTC）</option>
          </select>
        </label>
        {range === 'custom' && (
          <form className="gateway-pool-period" onSubmit={applyPeriod}>
            <label>
              起始日期
              <input
                type="date"
                value={from}
                max={until || today}
                required
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label>
              结束日期
              <input
                type="date"
                value={until}
                min={from}
                max={today}
                required
                onChange={(e) => setUntil(e.target.value)}
              />
            </label>
            <button type="submit" className="button">
              应用日期
            </button>
          </form>
        )}
        {query && <span className="small muted">每 20 秒自动刷新</span>}
        {query && (
          <button className="button" type="button" onClick={() => setRevision((n) => n + 1)}>
            <RefreshCw size={14} aria-hidden="true" /> 刷新
          </button>
        )}
      </div>
      {query && <PeriodReport key={query} query={query} revision={revision} />}
    </div>
  );
}

function PeriodReport({ query, revision }: { query: string; revision: number }) {
  const report = useLoad(
    () => api<GatewayDashboard>(`/admin/openai-gateway/dashboard?${query}`),
    [query, revision],
  );
  return <DashboardReport {...report} />;
}
