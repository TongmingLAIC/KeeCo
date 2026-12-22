import type { Review } from './reviews/core';
import { SessionActionCard } from '@keeco/components/advanced/SessionActionCard';
import { historicalDeviceAlarm, mobileDeviceReference } from '@keeco/contracts/mobile-device';
import alarmsIcon from '@keeco/plugins/system-android-clock/icon.svg';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { formatFullDateTime } from '@keeco/shared/format';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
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

function historicalAlarm(input: unknown) {
  const parsed = historicalDeviceAlarm.safeParse(input);
  if (!parsed.success) return;
  const { at, label } = parsed.data;
  const time = new Intl.DateTimeFormat(interfaceLocale(), {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(at));
  return { message: label, clock: { time, caption: formatFullDateTime(at), handoff: false } };
}

type SummaryInput = Parameters<NonNullable<Review['summary']>>[0];

export const clockSummary: NonNullable<Review['summary']> = (call) => {
  const result = clockResult(call);
  if (!result) return;
  return {
    status: result.status,
    note: result.note,
    tone: result.tone,
    content: <DeviceClockResult result={result} />
  };
};

function clockResult({
  tool,
  input,
  device: request,
  approval,
  status: callStatus,
  truncated,
  output,
  outcome
}: SummaryInput): ClockResult | undefined {
  const device = tool === 'device.alarm.set' ? historicalAlarm(input) : request;
  if (!device?.clock) return;
  const { time, caption, handoff } = device.clock;

  const base = {
    provider: interfaceCopy(tool === 'device.alarm.set' ? '设闹钟' : '系统时钟'),
    label: interfaceCopy(approval ? '授权结果' : '执行结果'),
    time,
    caption,
    message: device.message
  };

  if (approval === 'rejected') return { ...base, status: interfaceCopy('已拒绝'), tone: 'neutral' };
  if (approval === 'cancelled' || callStatus === 'cancelled' || output?.status === 'cancelled')
    return { ...base, status: interfaceCopy('已取消'), tone: 'neutral' };
  if (callStatus === 'failed' || output?.status === 'failed') {
    const status = interfaceCopy('操作失败');
    const reason = output?.status === 'failed' ? outcome() : undefined;
    return { ...base, status, tone: 'warning', note: reason !== status ? reason : undefined };
  }
  if (callStatus !== 'succeeded') return;
  // Only a direct write with a returned reference confirms creation.
  if (
    output?.status === 'completed' &&
    !handoff &&
    !truncated &&
    mobileDeviceReference.safeParse(output.ref).success
  )
    return { ...base, status: interfaceCopy('已完成'), tone: 'success' };
  return {
    ...base,
    status: interfaceCopy('结果待核对'),
    tone: 'warning',
    note:
      output?.status === 'opened' || (handoff && output?.status === 'completed')
        ? outcome()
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
