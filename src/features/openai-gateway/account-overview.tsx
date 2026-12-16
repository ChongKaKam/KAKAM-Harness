import type {
  DeviceActivity,
  GatewayPoolReport,
  PoolKeyReport,
  RecentAttempt,
} from './dashboard-types';
import { cost, count, statusLabel, usd } from './pool-format';

const reasons: Record<string, string> = {
  disabled: '上游已停用',
  invalid: '上游密钥无效',
  exhausted: '上游额度耗尽',
  cooldown: '上游限流冷却中',
  route_unavailable: '没有可用路由',
  budget: '预算或余额不足，或无法安全预估本次费用',
  invalid_request: '请求格式不支持',
  unsupported_endpoint: '此接口不支持转发',
  invalid_body: '无法解析请求正文',
  invalid_content_type: '请使用 JSON 请求',
  body_too_large: '请求超出大小限制',
  origin_rejected: '请求来源不允许',
  invalid_replay_item: '历史消息格式不支持',
  unsupported_item_type: '输入类型不支持',
  stored_reference_not_supported: '请内联发送内容',
  unsupported_tool: '工具类型不支持',
  model_unavailable: '模型不在可用列表中',
  concurrency_limit: '达到并发上限',
  encrypted_history_route_unknown: '加密历史缺少来源，请固定到原上游',
  encrypted_history_scope_conflict: '当前上游与历史消息的来源不兼容',
  gateway_timeout: '转发超时',
  gateway_cancelled: '客户端已断开',
  gateway_interrupted: '服务重启',
  insufficient_quota: '上游额度耗尽',
  credit_balance_exhausted: '上游余额耗尽',
  rate_limit_exceeded: '上游限流',
  invalid_api_key: '上游密钥无效',
  unreadable_credential: '无法读取上游密钥',
  upstream_incomplete: '上游未完成',
  upstream_failure: '上游连接失败',
  usage_missing: '用量缺报',
  price_unavailable: '缺少对应费率',
  partial_price: '部分收费项缺少明细',
  catalog_unavailable: '无法获取模型列表',
  gateway_error: '网关处理失败',
  model_not_found: '上游没有此模型',
  context_length_exceeded: '超出上下文长度',
  billing_hard_limit_reached: '上游达到支出限额',
  organization_spend_limit_exceeded: '组织达到支出限额',
  organization_usage_limit_exceeded: '组织达到用量限额',
  project_spend_limit_exceeded: '项目达到支出限额',
};
const reason = (code: string) => reasons[code] ?? code;
const when = (time: number) => new Date(time).toLocaleString('zh-CN', { hour12: false });
const states: Record<RecentAttempt['costState'], string> = {
  pending: '转发中',
  estimated: '自动计价',
  manual: '已调整',
  rejected: '生成前拒绝',
  partial: '部分计价',
  unknown: '费用未知',
};

function KeyCard({
  row,
  attempts,
  devices,
  pool,
}: {
  row: PoolKeyReport;
  attempts: RecentAttempt[];
  devices: Map<string, string>;
  pool: GatewayPoolReport;
}) {
  const gaps = pool.incompleteReasons.filter((item) => item.id === row.id);
  const shared = pool.balances.find((b) => b.organization === row.organization);
  return (
    <article className="panel gateway-account-card" aria-label={row.name + ' 的费用'}>
      <header>
        <h3>
          {row.name} <small>#{row.id.slice(0, 8)}</small>
        </h3>
        <span className={row.status === 'ready' ? 'muted' : 'gateway-account-alert'}>
          {statusLabel(row.status)}
        </span>
      </header>
      <dl>
        <div>
          <dt>本月已计</dt>
          <dd>{cost(row.monthCalls, row.monthCostUsd)}</dd>
        </div>
        <div>
          <dt>剩余月预算</dt>
          <dd>{row.remainingBudgetUsd === null ? '未设置' : usd(row.remainingBudgetUsd)}</dd>
        </div>
        <div>
          <dt>区间费用 · {count(row.calls)} 次</dt>
          <dd>{cost(row.calls, row.costUsd)}</dd>
        </div>
        <div>
          <dt>累计费用 · {count(row.lifetimeCalls)} 次</dt>
          <dd>{cost(row.lifetimeCalls, row.lifetimeCostUsd)}</dd>
        </div>
      </dl>
      {row.estimatedRemainingUsd !== null && (
        <p>
          独立估算余额 <strong>{usd(row.estimatedRemainingUsd)}</strong>
          {row.balanceIncompleteCalls > 0 &&
            ` · 起算后有 ${count(row.balanceIncompleteCalls)} 次费用不完整`}
        </p>
      )}
      {row.organization && (
        <p className="muted">
          组织 {row.organization} ·{' '}
          {shared ? `共享估算余额 ${usd(shared.estimatedRemainingUsd)}` : '未设置共享余额'}
        </p>
      )}
      {gaps.length > 0 && (
        <p className="muted">
          区间费用不完整 ·{' '}
          {gaps.map((item) => `${reason(item.reason)} ${count(item.calls)} 次`).join(' / ')}
        </p>
      )}
      {row.pendingCalls > 0 && (
        <p>
          正在转发 {count(row.pendingCalls)} 次 · 本月预留 {usd(row.reservedUsd)}
        </p>
      )}
      {row.lifetimeIncompleteCalls > 0 && (
        <p className="muted">
          累计 {count(row.lifetimeIncompleteCalls)} 次费用不完整，本月{' '}
          {count(row.monthIncompleteCalls)} 次
          {row.uncertainUsd > 0 && ` · 缺报部分参考 ${usd(row.uncertainUsd)}`}
          {row.budgetMode === 'enforce' &&
            row.budgetUsd !== null &&
            row.uncertainUsd > 0 &&
            '（已从强制预算保留）'}
        </p>
      )}
      {row.lastUsedAt !== null ? (
        <details>
          <summary>
            最近出站 {when(row.lastUsedAt)} · 查看最近 {attempts.length} 次
          </summary>
          <ol>
            {attempts.map((a) => (
              <li key={a.requestId + '-' + a.attemptNo}>
                <div>
                  <strong>{a.model}</strong> · {states[a.costState]}{' '}
                  {a.costUsd !== null && usd(a.costUsd)}
                </div>
                <div>
                  {devices.get(a.deviceId) ?? '已撤销设备'} ·{' '}
                  {a.totalTokens === null ? '未报总量' : `${count(a.totalTokens)} Token`}
                  {a.errorCode && ` · ${reason(a.errorCode)}`}
                </div>
                <div className="muted">
                  {when(a.startedAt)} · 请求 #{a.requestId.slice(0, 8)} · 第 {a.attemptNo} 次
                </div>
              </li>
            ))}
          </ol>
        </details>
      ) : (
        <p className="muted">尚无出站记录</p>
      )}
    </article>
  );
}

function DeviceRow({
  device: d,
  upstreams,
  pool,
}: {
  device: DeviceActivity;
  upstreams: Map<string, PoolKeyReport>;
  pool: GatewayPoolReport;
}) {
  const fixed = d.fixedUpstreamId ? upstreams.get(d.fixedUpstreamId) : undefined;
  const last = d.lastUpstreamId ? upstreams.get(d.lastUpstreamId) : undefined;
  const breakdown = pool.devices.filter((r) => r.key === d.id);
  return (
    <li>
      <div className="gateway-device-line">
        <strong>
          {d.name} <small>#{d.id.slice(0, 8)}</small>
        </strong>
        <span>
          {fixed ? `固定到 ${fixed.name}` : `自动路由 · ${d.routeGroup}`}
          {fixed && fixed.status !== 'ready' && (
            <span className="gateway-account-alert"> · {statusLabel(fixed.status)}</span>
          )}
        </span>
      </div>
      <p>
        区间 {count(d.calls)} 次 · {cost(d.calls, d.costUsd)}　累计 {count(d.lifetimeCalls)} 次 ·{' '}
        {cost(d.lifetimeCalls, d.lifetimeCostUsd)}
        {d.incompleteCalls > 0 && `（其中 ${count(d.incompleteCalls)} 次费用不完整）`}
        {d.pendingCalls > 0 && ` · ${count(d.pendingCalls)} 次转发中`}
      </p>
      {breakdown.length > 0 && (
        <p className="muted">
          区间实际出站　
          {breakdown
            .map(
              (r) =>
                `${upstreams.get(r.id)?.name} ${count(r.calls)} 次 · ${cost(r.calls, r.costUsd)}`,
            )
            .join(' / ')}
        </p>
      )}
      <p className="muted">
        {last && d.lastDispatchAt !== null
          ? `最近出站 ${when(d.lastDispatchAt)} → ${last.name}`
          : '尚无出站记录'}
        {d.checkedAt !== null && ` · 接入检查 ${when(d.checkedAt)}`}
        {d.listedAt !== null && ` · 获取模型列表 ${when(d.listedAt)}`}
      </p>
      {d.blockedAt !== null && d.blockReason && (
        <p className={d.blockedAt >= (d.lastDispatchAt ?? 0) ? 'gateway-account-alert' : 'muted'}>
          最近拦截 {when(d.blockedAt)} · HTTP {d.blockStatus} · {reason(d.blockReason)} ·
          未产生模型费用
        </p>
      )}
    </li>
  );
}

export function AccountOverview({ pool }: { pool: GatewayPoolReport }) {
  if (!pool.keys.length && !pool.deviceActivity.length) return null;
  const upstreams = new Map(
    pool.keys.map((row) => {
      const shared = pool.balances.find((b) => b.organization === row.organization);
      const status =
        row.status !== 'ready'
          ? row.status
          : shared?.stale && shared.pauseWhenStale
            ? 'stale'
            : shared && shared.estimatedRemainingUsd <= 0
              ? 'balance'
              : row.budgetMode === 'enforce' &&
                  row.remainingBudgetUsd !== null &&
                  row.remainingBudgetUsd <= 0
                ? 'budget'
                : 'ready';
      return [row.id, { ...row, status }] as const;
    }),
  );
  const devices = new Map(pool.deviceActivity.map((row) => [row.id, row.name]));
  return (
    <section className="gateway-accounts" aria-label="分 Key 费用">
      <div className="gateway-dashboard-section-heading">
        <h2>上游 Key</h2>
        <a href="#/settings/openai-gateway">设置预算和路由</a>
      </div>
      <div className="gateway-account-grid">
        {[...upstreams.values()].map((row) => (
          <KeyCard
            key={row.id}
            row={row}
            attempts={pool.recentAttempts.filter((a) => a.upstreamId === row.id)}
            devices={devices}
            pool={pool}
          />
        ))}
      </div>
      <section className="panel gateway-devices" aria-label="设备 Key 活动">
        <h2>设备 Key</h2>
        <p className="small muted">
          费用归到请求实际使用的上游。修改绑定不会转移历史费用。接入检查和模型列表不计费。
        </p>
        {pool.deviceActivity.length ? (
          <ul>
            {pool.deviceActivity.map((d) => (
              <DeviceRow device={d} key={d.id} pool={pool} upstreams={upstreams} />
            ))}
          </ul>
        ) : (
          <p className="small muted">尚未签发设备 Key。</p>
        )}
      </section>
    </section>
  );
}
