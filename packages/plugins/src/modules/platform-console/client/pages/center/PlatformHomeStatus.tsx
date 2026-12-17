import { ChartColumn } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { MetricCard } from '@keeco/components/advanced/MetricCard';
import type { ApiError } from '@keeco/shared/api';
import { usePlatformServiceMonitor } from '@keeco/shared/hooks';

const refreshInterval = 60_000;

function unavailableReason(label: string, error: ApiError | null) {
  if (error?.status === 401 || error?.status === 403) return `无权查看${label}`;
  return `${label}暂不可用`;
}

/** The current node's collection health. */
export function PlatformHomeStatus({ to }: { to?: string }) {
  const runtime = usePlatformServiceMonitor({ refetchInterval: refreshInterval });
  const services = runtime.data?.services;
  const healthy = services?.filter((service) => service.status === 'ok').length ?? 0;
  return (
    <MetricCard
      label="节点服务"
      to={!runtime.error ? to : undefined}
      icon={ChartColumn}
      tone={
        runtime.error || !services?.length
          ? 'neutral'
          : healthy === services.length
            ? 'primary'
            : 'warning'
      }
      loading={runtime.isPending}
      unavailable={Boolean(runtime.error) || !services?.length}
      value={healthy}
      unit={services?.length ? `/ ${services.length}` : undefined}
      meta={
        runtime.error ? (
          <>
            {unavailableReason('节点运行状态', runtime.error)}
            <Button type="link" size="small" onClick={() => void runtime.refetch()}>
              重试
            </Button>
          </>
        ) : services?.length ? (
          healthy === services.length ? (
            '全部服务采集正常'
          ) : (
            `${services.length - healthy} 项服务采集异常`
          )
        ) : (
          '暂无服务采集数据'
        )
      }
    />
  );
}
