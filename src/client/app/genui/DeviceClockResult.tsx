import { createContext } from 'react';
import { SessionActionCard } from '@keeco/components/advanced/SessionActionCard';
import { mobileDeviceReference } from '@keeco/contracts/mobile-device';
import alarmsIcon from '@keeco/plugins/system-alarms/icon.svg';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { hasPendingApproval, presentCall, record } from '../session/callPresentation';
import type { SessionItemView } from '../session/types';
import { approvalResultStatus } from './approvalPresentation';
import { deviceApproval, deviceOutcome } from './deviceApproval';
import './DeviceClockResult.css';

interface ClockResult {
  provider: string;
  label: string;
  time: string;
  caption: string;
  message: string | undefined;
  status: string;
  tone: 'warning' | 'success' | 'neutral';
  note?: string | undefined;
}

export const ClockResultsContext = createContext<ReadonlyMap<string, ClockResult> | null>(null);

export function clockResult(item: SessionItemView, language: string): ClockResult | undefined {
  if (item.kind !== 'call') return;
  const payload = record(item.payload);
  const tool = payload?.tool;
  if (tool !== 'device.alarm.set' && tool !== 'device.timer.start') return;
  if (payload?.externalActivity || hasPendingApproval(payload)) return;
  const view = presentCall(payload, language);
  const device = deviceApproval(tool, view.input)?.device;
  if (!device?.clock) return;
  const { time, caption, handoff } = device.clock;
  const approval = approvalResultStatus(payload);
  const base = {
    provider: interfaceCopy(tool === 'device.alarm.set' ? '设闹钟' : '开始计时'),
    label: interfaceCopy(approval ? '授权结果' : '执行结果'),
    time,
    caption,
    message: device.message
  };
  const output = record(view.callResult);
  if (approval === 'rejected') return { ...base, status: interfaceCopy('已拒绝'), tone: 'neutral' };
  if (approval === 'cancelled' || view.status === 'cancelled' || output?.status === 'cancelled')
    return { ...base, status: interfaceCopy('已取消'), tone: 'neutral' };
  if (view.status === 'failed' || output?.status === 'failed') {
    const status = interfaceCopy('操作失败');
    const reason = output?.status === 'failed' ? deviceOutcome(tool, output) : undefined;
    return { ...base, status, tone: 'warning', note: reason !== status ? reason : undefined };
  }
  if (view.status !== 'succeeded') return;
  // Only a direct write with a returned reference confirms creation. Shortcuts cannot attest to it.
  if (
    output?.status === 'completed' &&
    !handoff &&
    !view.truncated &&
    mobileDeviceReference.safeParse(output.ref).success
  )
    return { ...base, status: interfaceCopy('已完成'), tone: 'success' };
  return {
    ...base,
    status: interfaceCopy('结果待核对'),
    tone: 'warning',
    note:
      output?.status === 'opened' || (handoff && output?.status === 'completed')
        ? deviceOutcome(tool, output)
        : undefined
  };
}

export function DeviceClockResult({ result }: { result: ClockResult }) {
  return (
    <div className="device-clock-result">
      <SessionActionCard
        provider={result.provider}
        icon={<img src={alarmsIcon} alt="" data-full />}
        label={result.label}
        title={result.time}
        status={result.status}
        tone={result.tone}
        fields={[]}
      >
        <div className="device-clock-detail">
          {result.message && <bdi>{result.message}</bdi>}
          <span>{result.caption}</span>
        </div>
        {result.note && <div>{result.note}</div>}
      </SessionActionCard>
    </div>
  );
}
