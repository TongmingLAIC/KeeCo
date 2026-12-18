import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { apiQuery, type ApiError } from '../api';

// ---- 平台「实例与运行时」服务监控 ----
// 数据来自后端实时采集（宿主 / 进程 / 数据库 / Docker 容器）；缺失即为真实缺失。

export type ServiceCollectionStatus = 'ok' | 'unknown' | 'error';

export type MetricUnit = '%' | 'MB' | 'count' | 'qps' | 'b/s' | 'duration';

export interface MetricDefinition {
  key: string;
  title: string;
  unit: MetricUnit;
  group: 'main' | 'more';
}

export interface HostMeta {
  kind: 'host';
  hostname: string;
  os: string;
  kernel: string;
  cpuCount: number;
  memTotal: number;
  uptime: number;
  deployedServices?: string[];
}

export interface ProcessMeta {
  kind: 'process';
  pid: number;
  startedAt: string;
  rss: number;
  cmdline: string;
}

export interface ContainerMeta {
  kind: 'container';
  containerName: string;
  image: string;
  state: string;
  status: string;
  created: string;
  restartCount: number;
  ports: Array<{ ip?: string; privatePort: number; publicPort?: number; type: string }>;
  dbVersion?: string;
  dbStartedAt?: string;
}

export interface DatabaseMeta {
  kind: 'database';
  version: string | null;
  startedAt: string | null;
}

export type ServiceMeta =
  HostMeta | ProcessMeta | ContainerMeta | DatabaseMeta | { kind: 'unknown' };

export interface OpsService {
  id: string;
  name: string;
  type: string;
  status: ServiceCollectionStatus;
  statusReason?: string;
  lastSampleAt?: string | null;
  meta: ServiceMeta | null;
  metrics: MetricDefinition[];
}

export interface ServiceMonitorResponse {
  scope: 'platform';
  generatedAt: string;
  node: { name: string };
  monitoring: {
    available: boolean;
    intervalMs?: number;
    reason: string | null;
    since: string | null;
    lastSampleAt: string | null;
  };
  docker: { available: boolean; reason: string | null };
  services: OpsService[];
}

export interface MetricsRangePoint {
  t: number;
  v: number;
}

export interface MetricsRangeResponse {
  service: string;
  from?: number;
  to?: number;
  status: ServiceCollectionStatus;
  statusReason?: string;
  since: string | null;
  lastSampleAt: string | null;
  series: Record<string, MetricsRangePoint[]>;
}

export function usePlatformServiceMonitor(options?: {
  refetchInterval?: number;
  query?: Omit<UseQueryOptions<ServiceMonitorResponse, ApiError>, 'queryKey' | 'queryFn'>;
}) {
  return useQuery<ServiceMonitorResponse, ApiError>({
    queryKey: ['platform', 'ops', 'service-monitor'],
    queryFn: () => apiQuery<ServiceMonitorResponse>('/api/center/v1/ops/service-monitor'),
    retry: false,
    refetchInterval: options?.refetchInterval,
    ...options?.query
  });
}

export function useServiceMetricsRange(
  serviceId: string | null,
  range: { seconds: number; from: number | null; to: number | null },
  options?: { refetchInterval?: number }
) {
  const custom = range.from !== null && range.to !== null;
  return useQuery<MetricsRangeResponse, ApiError>({
    queryKey: [
      'platform',
      'ops',
      'metrics-range',
      serviceId,
      custom ? range.from : range.seconds,
      range.to
    ],
    queryFn: async () => {
      const raw = await apiQuery<{
        service: string;
        from?: number;
        to?: number;
        status: MetricsRangeResponse['status'];
        statusReason?: string;
        since: string | null;
        lastSampleAt: string | null;
        series: Record<string, Array<[number, number]>>;
      }>('/api/center/v1/ops/metrics-range', {
        query: custom
          ? { service: serviceId!, from: String(range.from), to: String(range.to) }
          : { service: serviceId!, seconds: String(range.seconds) }
      });
      return {
        ...raw,
        series: Object.fromEntries(
          Object.entries(raw.series).map(([key, points]) => [
            key,
            points.map(([t, v]) => ({ t, v }))
          ])
        )
      };
    },
    enabled: serviceId !== null,
    retry: false,
    // 固定历史窗口不轮询；快捷窗口按调用方节奏刷新
    refetchInterval: custom ? 0 : options?.refetchInterval
  });
}
