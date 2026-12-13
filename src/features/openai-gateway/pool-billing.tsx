import { useState } from 'react';
import { api, post } from '../../client/api';
import { ErrorNote, Spinner, useLoad } from '../../client/components';
import type { PoolReviewAttempt } from './pool-types';
import type { GatewayPrice } from './pricing-types';
import { usd } from './pool-format';
import { poolAdminPath as base, fieldText as text, optionalNumber, EditDialog } from './pool-form';
import './report-table.css';

const tiers = { default: '标准', priority: 'Fast（Priority）', flex: 'Flex' };

export function PriceSettings() {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="gateway-pool-prices"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>模型计价费率</summary>
      {open && <PriceList />}
    </details>
  );
}

function PriceList() {
  const { data, error, reload } = useLoad(() => api<{ prices: GatewayPrice[] }>(`${base}/prices`));
  const [editing, setEditing] = useState<GatewayPrice | 'new'>();
  const [filter, setFilter] = useState('');
  if (error)
    return (
      <>
        <ErrorNote text={error} />
        <button className="button" onClick={reload}>
          重新加载费率
        </button>
      </>
    );
  if (!data) return <Spinner />;
  const prices = data.prices.filter((row) =>
    row.model.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  return (
    <div className="gateway-pool-prices-content">
      <p className="small muted">
        每百万 Token 的美元价格。新费率从保存时生效，历史费用沿用当时费率。
      </p>
      <div className="gateway-pool-heading">
        <label>
          筛选模型
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <button className="button" onClick={() => setEditing('new')}>
          添加模型费率
        </button>
      </div>
      {prices.length ? (
        <div
          className="gateway-dashboard-scroll"
          role="region"
          aria-label="模型计价列表"
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                {[
                  '模型 / 层级',
                  '最低输入 Token',
                  '普通输入',
                  '缓存读取',
                  '写入 30 分钟',
                  '写入 12 小时',
                  '输出',
                  '来源',
                  '生效时间',
                  '操作',
                ].map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {prices.map((row) => (
                <tr key={row.id}>
                  <th scope="row">
                    {row.model} / {tiers[row.tier]}
                  </th>
                  <td>{row.thresholdTokens.toLocaleString()}</td>
                  <td>{usd(row.input)}</td>
                  <td>{usd(row.cached)}</td>
                  <td>{usd(row.write30m)}</td>
                  <td>{usd(row.write12h)}</td>
                  <td>{usd(row.output)}</td>
                  <td>{row.source === 'builtin' ? '内置' : '本地'}</td>
                  <td>{new Date(row.effectiveAt).toLocaleString()}</td>
                  <td>
                    <button
                      className="button"
                      aria-label={`调整 ${row.model} ${tiers[row.tier]} ${row.thresholdTokens} 费率`}
                      onClick={() => setEditing(row)}
                    >
                      调整
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="small muted">没有匹配的模型费率。</p>
      )}
      {editing && (
        <PriceDialog
          price={editing === 'new' ? undefined : editing}
          close={() => setEditing(undefined)}
          saved={reload}
        />
      )}
    </div>
  );
}

function PriceDialog({
  price,
  close,
  saved,
}: {
  price?: GatewayPrice;
  close: () => void;
  saved: () => void;
}) {
  return (
    <EditDialog
      title={price ? `调整费率 · ${price.model}` : '添加模型费率'}
      close={close}
      saved={saved}
      save={(form) =>
        api(`${base}/prices`, {
          method: 'PUT',
          body: JSON.stringify({
            model: text(form, 'model'),
            tier: text(form, 'tier'),
            thresholdTokens: Number(text(form, 'thresholdTokens')),
            input: Number(text(form, 'input')),
            cached: Number(text(form, 'cached')),
            output: Number(text(form, 'output')),
            write30m: optionalNumber(form, 'write30m'),
            write12h: optionalNumber(form, 'write12h'),
          }),
        })
      }
    >
      <label>
        模型 ID
        <input name="model" defaultValue={price?.model} required maxLength={160} />
      </label>
      <div className="gateway-pool-pair">
        <label>
          服务层级
          <select name="tier" defaultValue={price?.tier ?? 'default'}>
            {Object.entries(tiers).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          输入 Token 门槛
          <input
            name="thresholdTokens"
            type="number"
            min="0"
            step="1"
            required
            defaultValue={price?.thresholdTokens ?? 0}
          />
        </label>
      </div>
      <p className="small muted">单位为 USD / 百万 Token。缓存写入价格可留空。</p>
      <div className="gateway-pool-pair">
        {(
          [
            ['input', '普通输入'],
            ['cached', '缓存读取'],
            ['output', '输出'],
            ['write30m', '30 分钟缓存写入'],
            ['write12h', '12 小时缓存写入'],
          ] as const
        ).map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              name={key}
              type="number"
              step="any"
              min="0"
              defaultValue={price?.[key] ?? ''}
              required={key !== 'write30m' && key !== 'write12h'}
            />
          </label>
        ))}
      </div>
    </EditDialog>
  );
}

export function ReviewSettings() {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  return (
    <details className="gateway-pool-prices" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>核对未结费用</summary>
      {open && <ReviewPage key={offset} offset={offset} setOffset={setOffset} />}
    </details>
  );
}

function ReviewPage({
  offset,
  setOffset,
}: {
  offset: number;
  setOffset: (offset: number) => void;
}) {
  const limit = 20;
  const { data, error, reload } = useLoad(
    () =>
      api<{ attempts: PoolReviewAttempt[]; total: number }>(
        `${base}/reviews?offset=${offset}&limit=${limit}`,
      ),
    [offset],
  );
  const [selected, setSelected] = useState<PoolReviewAttempt>();
  const [feedback, setFeedback] = useState('');
  if (error)
    return (
      <>
        <ErrorNote text={error} />
        <button className="button" onClick={reload}>
          重新加载待核对费用
        </button>
      </>
    );
  if (!data) return <Spinner />;
  return (
    <div className="gateway-pool-prices-content">
      {feedback && (
        <p className="small" role="status">
          {feedback}
        </p>
      )}
      <p className="small muted">
        {data.total
          ? `${data.total} 条转发记录缺少完整费用。确认金额后，网关会按该金额记账并释放这笔预留。`
          : '当前没有待核对费用。'}
      </p>
      <ul className="gateway-pool-list">
        {data.attempts.map((item) => (
          <li key={item.id}>
            <div>
              <strong>{item.upstreamName}</strong> · {item.model}
              <p className="small muted">
                {new Date(item.endedAt).toLocaleString()} ·{' '}
                {item.costState === 'unknown' ? '费用未知' : `部分估算 ${usd(item.estimatedUsd)}`} ·
                预留 {usd(item.reservedUsd)}
              </p>
            </div>
            <button className="button" onClick={() => setSelected(item)}>
              核对
            </button>
          </li>
        ))}
      </ul>
      {(offset > 0 || data.total > limit) && (
        <div className="gateway-pool-actions">
          <button
            className="button"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - limit))}
          >
            上一页
          </button>
          <button
            className="button"
            disabled={offset + limit >= data.total}
            onClick={() => setOffset(offset + limit)}
          >
            下一页
          </button>
        </div>
      )}
      {selected && (
        <EditDialog
          title="核对转发费用"
          close={() => setSelected(undefined)}
          submitLabel="确认入账"
          saved={() => {
            setFeedback('已确认费用并释放预留。');
            if (data.attempts.length === 1 && offset > 0) setOffset(Math.max(0, offset - limit));
            else reload();
          }}
          save={(form) =>
            post(`${base}/reviews/${encodeURIComponent(selected.id)}`, {
              amountUsd: Number(text(form, 'amount')),
            })
          }
        >
          <p className="small">
            {selected.upstreamName} · {selected.model} ·{' '}
            {new Date(selected.endedAt).toLocaleString()}
          </p>
          <p className="small muted">
            本地估算 {usd(selected.estimatedUsd)}，当前预留 {usd(selected.reservedUsd)}
            。请核对后输入这次请求的完整费用。确认无费用时可填 0。
          </p>
          <label>
            确认费用（USD）
            <input name="amount" type="number" min="0" step="0.000001" required />
          </label>
        </EditDialog>
      )}
    </div>
  );
}
