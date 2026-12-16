import { Fragment } from 'react';
import type { ComputerUseStatus } from '@keeco/shared/api/interactions';

export type CapacityFact =
  | { kind: 'ready'; live: number; maxLive: number }
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'unavailable' }
  | { kind: 'unconfigured' };

const driverLabels = { verified: '已通过', failed: '未通过', unconfigured: '未配置' };
const reachabilityLabels = { reachable: '可达', unreachable: '不可达', unknown: '未知' };
const keecoLabels = {
  granted: '已授权',
  denied: '已拒绝',
  revoked: '已撤销',
  unset: '未授权',
  unknown: '未知'
};
const osLabels = {
  granted: '已授予',
  denied: '已拒绝',
  pending: '待授权',
  unknown: '未知',
  not_applicable: '不适用'
};

export function computerGates(status: ComputerUseStatus): NonNullable<ComputerUseStatus['gates']> {
  if (status.gates) return status.gates;
  const trusted =
    status.driver?.verified && status.composed && !status.probeError ? status.capabilities : null;
  const states = trusted?.permissionStates;
  const osAuthorization = !trusted
    ? 'unknown'
    : !states?.length
      ? 'not_applicable'
      : states.some((row) => row.state === 'denied')
        ? 'denied'
        : states.some((row) => row.state === 'prompt')
          ? 'pending'
          : states.some((row) => row.state !== 'granted' && row.state !== 'not_applicable')
            ? 'unknown'
            : states.some((row) => row.state === 'granted')
              ? 'granted'
              : 'not_applicable';
  return {
    driver: !status.configured ? 'unconfigured' : status.driver?.verified ? 'verified' : 'failed',
    reachability: status.probeError ? 'unreachable' : trusted ? 'reachable' : 'unknown',
    keecoAuthorization: 'unknown',
    osAuthorization
  };
}

export function capacityText(capacity: CapacityFact) {
  if (capacity.kind === 'loading') return '正在读取';
  if (capacity.kind === 'forbidden') return '无权查看';
  if (capacity.kind === 'unavailable') return '无法读取';
  if (capacity.kind === 'unconfigured') return '未配置';
  return capacity.live >= capacity.maxLive
    ? `已满 · ${capacity.live} / ${capacity.maxLive}`
    : `${capacity.live} / ${capacity.maxLive}`;
}

export function AvailabilityFacts({
  capacity,
  status,
  className
}: {
  capacity?: CapacityFact;
  status: ComputerUseStatus | null;
  className: string;
}) {
  const gates = status ? computerGates(status) : null;
  const missing = status ? null : '无法读取';
  const rows = [
    ...(capacity ? [['容量', capacityText(capacity)] as const] : []),
    ['驱动', gates ? driverLabels[gates.driver] : missing],
    ['设备可达性', gates ? reachabilityLabels[gates.reachability] : missing],
    ['KeeCo 授权', gates ? keecoLabels[gates.keecoAuthorization] : missing],
    ['OS 授权', gates ? osLabels[gates.osAuthorization] : missing]
  ];
  return (
    <dl className={className}>
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
