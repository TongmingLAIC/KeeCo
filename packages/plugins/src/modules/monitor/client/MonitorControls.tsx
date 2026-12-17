import { Button, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { useMonitorPerformance } from './monitorApi';

import type { RunStatus } from '@keeco/contracts';
import { CircleCheck, CircleSlash, CircleX, Loader, Timer } from 'lucide-react';
import { runStatus } from './monitorFormat';

export function RunBadge({ status }: { status: RunStatus }) {
  const Icon = {
    succeeded: CircleCheck,
    failed: CircleX,
    canceled: CircleSlash,
    running: Loader,
    pending: Timer,
    canceling: Loader
  }[status];
  return (
    <span className="mon-badge" data-status={status}>
      <Icon aria-hidden size={14} />
      {runStatus(status)}
    </span>
  );
}

export function Bar({ fraction }: { fraction: number }) {
  return (
    <span className="monitor-track" aria-hidden>
      <span style={{ width: 100 * Math.min(1, Math.max(0, fraction)) + '%' }} />
    </span>
  );
}

export function LoadMore({
  more,
  label
}: {
  more: ReturnType<typeof useMonitorPerformance>['more'];
  label: string;
}) {
  if (!more.available) return null;
  const action = (
    <Button type="text" loading={more.busy} onClick={() => void more.load()}>
      {more.failed ? copy('重试') : label}
    </Button>
  );
  return more.failed ? (
    <StatusNotice tone="error" actions={action}>
      {copy('下一页加载失败，已保留当前记录。')}
    </StatusNotice>
  ) : (
    action
  );
}
