import { useState } from 'react';
import { ArrowDown, ArrowUp, Minus, Plus } from 'lucide-react';
import { SourceTag } from './cycle-meter';
import { patch } from '../../client/api';
import { SegmentedControl } from '../../client/segmented-control';
import { EditDialog, fieldText, poolAdminPath } from './pool-form';
import { accountStatus, statusLabel, usd } from './pool-format';
import type { GatewayPool, KeyAccount, PoolDevice, PoolUpstream } from './pool-types';
import './device-route.css';

const modes = [
  { value: 'priority', label: '主备顺序' },
  { value: 'balanced', label: '自动均衡' },
  { value: 'fixed', label: '固定上游' },
] as const;
type Mode = (typeof modes)[number]['value'];

export function readDeviceRoute(form: FormData) {
  const mode = fieldText(form, 'routeMode');
  const fixedUpstreamId = mode === 'fixed' ? fieldText(form, 'fixedUpstreamId') : null;
  const upstreamOrder = mode === 'priority' ? form.getAll('upstreamOrder').map(String) : [];
  if (mode === 'priority' && !upstreamOrder.length) throw new Error('请添加至少一把上游密钥。');
  if (mode === 'fixed' && !fixedUpstreamId) throw new Error('请选择固定的上游密钥。');
  const allowCustomUpstreams = mode === 'balanced' && form.has('allowCustomUpstreams');
  return { fixedUpstreamId, upstreamOrder, allowCustomUpstreams };
}

function RouteStatus({ row, account }: { row: PoolUpstream; account?: KeyAccount }) {
  const remaining = account?.remainingBudgetUsd;
  const state = account ? accountStatus(account) : row.enabled ? row.state : 'disabled';
  return (
    <span className="small muted">
      <span className={state !== 'ready' ? 'gateway-account-alert' : undefined}>
        {statusLabel(state)}
      </span>
      {remaining != null &&
        ` · ${remaining < 0 ? '超预算' : '本地剩余'} ${usd(Math.abs(remaining))}`}
    </span>
  );
}

export function DeviceRouteFields({
  pool,
  device,
  group,
}: {
  pool: Pick<GatewayPool, 'upstreams' | 'accounts'>;
  device?: PoolDevice;
  group: string;
}) {
  const current = device?.routeGroup === group ? device : undefined;
  const pinned = current?.fixedUpstreamId;
  const candidates = pool.upstreams.filter(
    (row) => row.routeGroup === group && (!row.legacyOnly || row.id === pinned),
  );
  const selectable = candidates.filter((row) => !row.legacyOnly);
  const custom = selectable.filter((row) => row.source === 'custom');
  const officialAvailable = selectable.some((row) => row.source === 'official' && row.enabled);
  const [allowCustom, setAllowCustom] = useState(current?.allowCustomUpstreams ?? false);
  const [mode, setMode] = useState<Mode>(
    !current || current.upstreamOrder?.length ? 'priority' : pinned ? 'fixed' : 'balanced',
  );
  const [fixed, setFixed] = useState(pinned ?? candidates.find((row) => row.enabled)?.id ?? '');
  const [customOrder, setOrder] = useState<string[]>();
  const order =
    customOrder ??
    (current?.upstreamOrder?.length
      ? current.upstreamOrder
      : selectable
          .filter(
            (row) =>
              row.id === pinned ||
              (row.enabled &&
                (row.source === 'official' || !officialAvailable || current?.allowCustomUpstreams)),
          )
          .sort((a, b) => Number(b.id === pinned) - Number(a.id === pinned))
          .slice(0, 100)
          .map((row) => row.id));
  const [announcement, setAnnouncement] = useState('');
  const byId = new Map(selectable.map((row) => [row.id, row]));
  const selected = order.map((id) => byId.get(id)).filter((row) => !!row);
  const excluded = selectable.filter((row) => !order.includes(row.id));
  const accounts = new Map(pool.accounts.map((row) => [row.id, row]));
  const fixedRow = candidates.find((row) => row.id === fixed);

  function move(index: number, offset: number) {
    const next = index + offset;
    if (next < 0 || next >= selected.length) return;
    const ids = selected.map((row) => row.id);
    [ids[index], ids[next]] = [ids[next], ids[index]];
    setOrder(ids);
    setAnnouncement(`${selected[index].name} 已移至第 ${next + 1} 位`);
  }

  return (
    <div className="gateway-device-route">
      <input type="hidden" name="routeMode" value={mode} />
      <SegmentedControl label="分配方式" options={modes} value={mode} onChange={setMode} />
      {mode === 'priority' && (
        <>
          <p className="small muted">
            优先用第一把，额度用尽或不可用时依次往下选。带加密历史的会话只能切到兼容的上游。
          </p>
          <ol className="gateway-route-order" aria-label="主备顺序">
            {selected.map((row, index) => (
              <li key={row.id}>
                <input type="hidden" name="upstreamOrder" value={row.id} />
                <span className="gateway-route-rank">{index + 1}</span>
                <div className="gateway-route-label">
                  <div className="gateway-source-name">
                    <strong>{row.name}</strong>
                    <SourceTag source={row.source} />
                  </div>
                  {row.source === 'custom' && (
                    <span className="small muted">{new URL(row.baseUrl).host}</span>
                  )}
                  <RouteStatus row={row} account={accounts.get(row.id)} />
                </div>
                {selected.length > 1 && (
                  <div className="gateway-route-buttons">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`上移 ${row.name}`}
                      aria-disabled={index === 0}
                      title="上移"
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`下移 ${row.name}`}
                      aria-disabled={index === selected.length - 1}
                      title="下移"
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`移出顺序 ${row.name}`}
                      title="移出顺序"
                      onClick={() => {
                        setOrder(order.filter((id) => id !== row.id));
                        setAnnouncement(`${row.name} 已移出顺序`);
                      }}
                    >
                      <Minus size={16} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ol>
          {!selected.length && (
            <p className="small gateway-account-alert">请添加至少一把上游密钥。</p>
          )}
          {selected.length === 1 && (
            <p className="small muted">当前仅有一把密钥，耗尽后将暂停转发。</p>
          )}
          {selected.length >= 100 && <p className="small muted">主备顺序最多包含 100 把密钥。</p>}
          {excluded.length > 0 && (
            <div className="gateway-route-add">
              {excluded.map((row) => (
                <button
                  type="button"
                  className="button"
                  key={row.id}
                  disabled={selected.length >= 100}
                  aria-label={`加入顺序 ${row.name}`}
                  onClick={() => {
                    setOrder([...order, row.id]);
                    setAnnouncement(`${row.name} 已加入顺序`);
                  }}
                >
                  <Plus size={16} aria-hidden="true" />
                  <span>
                    {row.name}
                    {row.source === 'custom' ? ' · 自定义' : ''}
                    {!row.enabled && '（已停用）'}
                  </span>
                </button>
              ))}
            </div>
          )}
          <span className="gateway-route-announcement" aria-live="polite">
            {announcement}
          </span>
        </>
      )}
      {mode === 'balanced' && (
        <>
          <p className="small muted">按预算和权重分配新会话，已有会话优先沿用原上游。</p>
          {(custom.length > 0 || allowCustom) && (
            <div className="gateway-custom-access">
              <label className="gateway-pool-check">
                <input
                  type="checkbox"
                  name="allowCustomUpstreams"
                  checked={allowCustom}
                  required={!officialAvailable}
                  onChange={(e) => setAllowCustom(e.target.checked)}
                />
                允许使用同组自定义上游
              </label>
              <p className="small muted">
                {!allowCustom && !officialAvailable ? '本组没有可用的官方上游。' : ''}
                勾选后，当前及以后加入本组的自定义服务均可接收此设备的请求。
                {custom.length > 0 &&
                  '当前包括 ' + custom.map((row) => new URL(row.baseUrl).host).join('、') + '。'}
              </p>
            </div>
          )}
        </>
      )}
      {mode === 'fixed' && (
        <>
          <label>
            上游分配
            <select
              name="fixedUpstreamId"
              value={fixed}
              required
              onChange={(event) => setFixed(event.target.value)}
            >
              {!fixed && <option value="">请选择上游</option>}
              {candidates.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                  {row.source === 'custom' ? ' · 自定义' : ''}
                </option>
              ))}
            </select>
          </label>
          {fixedRow && (
            <div className="gateway-source-name">
              <SourceTag source={fixedRow.source} />
              {fixedRow.source === 'custom' && (
                <span className="small muted">{new URL(fixedRow.baseUrl).host}</span>
              )}
              <RouteStatus row={fixedRow} account={accounts.get(fixed)} />
            </div>
          )}
          <p className="small muted">该设备仅使用选中的密钥，额度耗尽后暂停转发。</p>
        </>
      )}
    </div>
  );
}

export function DeviceRouteDialog({
  device,
  upstreams,
  accounts = [],
  close,
  saved,
}: {
  device: PoolDevice;
  upstreams: PoolUpstream[];
  accounts?: KeyAccount[];
  close: () => void;
  saved: () => void;
}) {
  const [group, setGroup] = useState(device.routeGroup);
  const groups = [
    ...new Set([
      device.routeGroup,
      ...upstreams.filter((row) => !row.legacyOnly).map((row) => row.routeGroup),
    ]),
  ];
  return (
    <EditDialog
      title={`设备路由 · ${device.name}`}
      close={close}
      saved={saved}
      save={(form) =>
        patch(`${poolAdminPath}/keys/${encodeURIComponent(device.id)}/route`, {
          routeGroup: group,
          ...readDeviceRoute(form),
        })
      }
    >
      <label>
        可用路由组
        <select value={group} onChange={(event) => setGroup(event.target.value)}>
          {groups.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
      </label>
      <DeviceRouteFields key={group} pool={{ upstreams, accounts }} device={device} group={group} />
    </EditDialog>
  );
}
