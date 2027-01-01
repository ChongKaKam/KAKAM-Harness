import { useState, type ReactNode } from 'react';
import { SourceTag } from './cycle-meter';
import type { GatewayDashboard } from './dashboard-types';
import { accountStatus, count, duration, percent, statusLabel, usd } from './pool-format';

type Report = NonNullable<GatewayDashboard['pool']>;

const reasons: Record<string, string> = {
  insufficient_quota: '上游额度耗尽',
  credit_balance_exhausted: '上游余额耗尽',
  billing_hard_limit_reached: '上游达到支出限额',
  organization_spend_limit_exceeded: '组织达到支出限额',
  organization_usage_limit_exceeded: '组织达到用量限额',
  project_spend_limit_exceeded: '项目达到支出限额',
  invalid_api_key: '上游密钥无效',
  rate_limit_exceeded: '上游限流',
};

function ReportTable({
  name,
  headers,
  rows,
}: {
  name: string;
  headers: string[];
  rows: { key: string; cells: ReactNode[] }[];
}) {
  if (!rows.length) return null;
  return (
    <div className="gateway-pool-report-table">
      <h4>{name}</h4>
      <div className="gateway-dashboard-scroll" tabIndex={0} role="region" aria-label={name}>
        <table aria-label={name}>
          <thead>
            <tr>
              {headers.map((head) => (
                <th key={head} scope="col">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">{row.cells[0]}</th>
                {row.cells.slice(1).map((value, index) => (
                  <td key={headers[index + 1]}>{value}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MetricList({ metrics }: { metrics: [string, ReactNode][] }) {
  return (
    <dl className="gateway-key-metrics">
      {metrics.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function KeyReport({ pool, row }: { pool: Report; row: Report['keys'][number] }) {
  const [open, setOpen] = useState(false);
  const breakdown = (rows: Report['devices']) =>
    rows
      .filter((item) => item.id === row.id)
      .map((item) => ({
        key: item.key,
        cells: [item.name, count(item.calls), count(item.succeeded), usd(item.costUsd)],
      }));
  return (
    <details className="gateway-key-report" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="gateway-source-name">
          <strong>{row.name}</strong> <SourceTag source={row.source} />{' '}
          <small>{statusLabel(accountStatus(row))}</small>
        </span>
        <span className="gateway-key-summary">
          {count(row.calls)} 次尝试 · 成功 {percent(row.successRate)} · 缓存命中{' '}
          {percent(row.cacheRequestRate)} · {usd(row.costUsd)}
          {row.partialCalls + row.unknownCalls > 0 &&
            ` · ${count(row.partialCalls + row.unknownCalls)} 次费用不完整`}
          {row.remainingBudgetUsd !== null &&
            row.remainingBudgetUsd <= 0 &&
            accountStatus(row) !== 'budget' &&
            ' · 本期预算已用完'}
        </span>
      </summary>
      {open && (
        <>
          <p className="small muted">
            当前路由组 {row.routeGroup} · 组织 {row.organization || '未指定'} · 项目{' '}
            {row.project || '未指定'}
          </p>
          <MetricList
            metrics={[
              ['出站尝试', count(row.calls)],
              [
                '成功 / 失败 / 取消',
                `${count(row.succeeded)} / ${count(row.failed)} / ${count(row.cancelled)}`,
              ],
              ['平均返回时间', duration(row.averageDurationMs)],
              ['缓存命中次数', `${count(row.cacheHits)} / ${count(row.cacheSamples)} 次有报告`],
              ['缓存请求命中率', percent(row.cacheRequestRate)],
              ['缓存 Token 比例', percent(row.cacheHitRate)],
              [
                '输入 / 缓存读取 / 输出 Token',
                `${count(row.inputTokens)} / ${count(row.cachedInputTokens)} / ${count(row.outputTokens)}`,
              ],
              ['总 Token', count(row.totalTokens)],
              ['本地预估输入 Token', count(row.estimatedInputTokens)],
              ['本地计入费用', usd(row.costUsd)],
              ['完整 / 部分计价', `${count(row.pricedCalls)} / ${count(row.partialCalls)} 次`],
              [
                '费用未知 / 未执行拒绝',
                `${count(row.unknownCalls)} / ${count(row.rejectedCalls)} 次`,
              ],
              ['本期已记费用', usd(row.monthCostUsd)],
              ['本期预算', row.budgetUsd === null ? '未设置' : usd(row.budgetUsd)],
              ['当前可用预算', usd(row.remainingBudgetUsd)],
              ['本期在途预留', usd(row.reservedUsd)],
              ['限流次数', count(row.rateLimited)],
              ['故障切换次数', count(row.failovers)],
              [
                '最近调用',
                row.lastUsedAt === null ? '—' : new Date(row.lastUsedAt).toLocaleString(),
              ],
            ]}
          />
          <ReportTable
            name={pool.granularity === 'hour' ? '按小时统计（UTC）' : '按日统计（UTC）'}
            headers={[
              pool.granularity === 'hour' ? '小时' : '日期',
              '出站尝试',
              '成功率',
              '缓存 Token 比例',
              '本地费用',
            ]}
            rows={pool.daily
              .filter((day) => day.id === row.id)
              .map((day) => ({
                key: day.day,
                cells: [
                  day.day,
                  count(day.calls),
                  percent(day.calls ? (100 * day.succeeded) / day.calls : null),
                  percent(day.cacheHitRate),
                  usd(day.costUsd),
                ],
              }))}
          />
          <ReportTable
            name="按模型统计"
            headers={['模型', '出站尝试', '成功', '本地费用']}
            rows={breakdown(pool.models)}
          />
          <ReportTable
            name="按设备统计"
            headers={['设备', '出站尝试', '成功', '本地费用']}
            rows={breakdown(pool.devices)}
          />
          <ReportTable
            name="故障切换原因"
            headers={['原因', '次数']}
            rows={pool.reasons
              .filter((reason) => reason.id === row.id)
              .map((reason) => ({
                key: reason.reason,
                cells: [reasons[reason.reason] ?? reason.reason, count(reason.calls)],
              }))}
          />
        </>
      )}
    </details>
  );
}

export function PoolReport({ pool }: { pool: Report }) {
  return (
    <section className="panel gateway-pool-report" aria-label="上游密钥报表">
      <div className="gateway-dashboard-section-heading">
        <h2>上游密钥报表</h2>
        <a href="#/settings/openai-gateway">管理密钥池</a>
      </div>
      <MetricList
        metrics={[
          ['已记录设备请求', count(pool.logicalRequests)],
          [
            '设备请求最终成功率',
            percent(
              pool.logicalRequests ? (100 * pool.logicalSucceeded) / pool.logicalRequests : null,
            ),
          ],
          ['故障切换次数', count(pool.failovers)],
          ['历史未归属调用', count(pool.unattributedCalls)],
        ]}
      />
      {pool.organizations.length > 0 && (pool.keys.length > 1 || pool.organizations.length > 1) && (
        <ReportTable
          name="按出站组织汇总"
          headers={['组织', '使用的 Key', '已知项目', '尝试', '费用不完整', '区间费用（USD）']}
          rows={pool.organizations
            .filter((row) => row.organization)
            .map((row) => ({
              key: row.organization,
              cells: [
                row.organization,
                count(row.keys),
                count(row.projects),
                count(row.calls),
                count(row.unreviewedCalls),
                usd(row.costUsd),
              ],
            }))}
        />
      )}
      {pool.balances.length > 0 && (
        <div>
          <h3>组织余额</h3>
          <p className="small muted">
            估算余额扣除起算后的已记费用、在途预留和缺报风险金额。网关外消费和充值会造成偏差。
          </p>
          {pool.balances.map((org) => (
            <div className="gateway-org-balance" key={org.organization}>
              <h4>{org.organization}</h4>
              {org.stale && (
                <p className="small">
                  {org.pauseWhenStale
                    ? '余额超过 30 天未确认，已暂停向该组织分配请求。'
                    : '余额超过 30 天未确认，请更新余额估算。'}
                </p>
              )}
              <MetricList
                metrics={[
                  ['估算余额', usd(org.estimatedRemainingUsd)],
                  ['已确认余额', usd(org.balanceUsd)],
                  ['确认时间', new Date(org.confirmedAt).toLocaleString()],
                  ['在途预留', usd(org.reservedUsd)],
                  ['缺报风险金额', usd(org.uncertainUsd)],
                  ['在途或费用不完整', `${count(org.unknownCalls)} 次`],
                ]}
              />
            </div>
          ))}
        </div>
      )}
      <div>
        <h3>按上游密钥</h3>
        <p className="small muted">
          展开查看模型、设备和{pool.granularity === 'hour' ? '逐小时' : '逐日'}明细。费用以 USD
          计，预算和预留显示当前值。
        </p>
        {pool.keys.length ? (
          pool.keys.map((row) => <KeyReport key={row.id} pool={pool} row={row} />)
        ) : (
          <p className="small muted">尚未配置上游密钥。</p>
        )}
      </div>
    </section>
  );
}
