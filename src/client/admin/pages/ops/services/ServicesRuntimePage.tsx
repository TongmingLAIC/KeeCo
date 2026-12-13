import { LoadFailure } from '@keeco/components/basic/LoadFailure';
/** Read-only node monitoring: collection status is not service liveness, and stale data stays visible. */
import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { rebaseAdminHref } from '../../../routing';
import { useLocation } from 'react-router-dom';
import {
  Button,
  ContentState,
  CopyableText,
  Descriptions,
  Skeleton,
  Tag
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ManagementRouteButton } from '../../ManagementRouteButton';
import {
  usePlatformServiceMonitor,
  useServiceMetricsRange,
  type ContainerMeta,
  type DatabaseMeta,
  type HostMeta,
  type ProcessMeta,
  type OpsService
} from '@keeco/shared/hooks/platformServiceMonitor';
import { ChartModal, MetricCardGroup } from './ServiceCharts';
import {
  ServiceListPanel,
  STATUS_LABELS,
  STATUS_TAG_COLORS,
  TYPE_LABELS
} from './ServiceListPanel';
import {
  DEFAULT_MONITOR_RANGE,
  MONITOR_RANGES,
  TimeRangeBar,
  type MonitorTimeRange
} from './TimeRangeBar';
import './ServicesRuntimePage.css';

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(0)} GB`;
  return `${(bytes / 1048576).toFixed(0)} MB`;
}

function formatDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatClock(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatPorts(ports: ContainerMeta['ports']): string {
  if (ports.length === 0) return '—';
  return ports
    .map(
      (port) => `${port.publicPort ? `${port.publicPort}:` : ''}${port.privatePort}/${port.type}`
    )
    .join('，');
}

/** 服务元数据卡：随选中服务变化（host / container / database / process / unknown）。 */
function ServiceMetaCard({ service }: { service: OpsService }) {
  const meta = service.meta;
  let body: ReactNode;
  if (!meta || meta.kind === 'unknown') {
    body = (
      <Descriptions column={{ xs: 1, md: 2 }} size="small">
        <Descriptions.Item label="服务">{service.name}</Descriptions.Item>
        <Descriptions.Item label="类型">
          {TYPE_LABELS[service.type] ?? service.type}
        </Descriptions.Item>
        <Descriptions.Item label="说明" span="filled">
          <span className="services-meta-muted">未获取到容器、宿主或进程信息。</span>
        </Descriptions.Item>
      </Descriptions>
    );
  } else if (meta.kind === 'host') {
    const host = meta as HostMeta;
    body = (
      <Descriptions column={{ xs: 1, md: 2 }} size="small">
        <Descriptions.Item label="主机名">
          <CopyableText value={host.hostname} fallback="—" />
        </Descriptions.Item>
        <Descriptions.Item label="系统">{`${host.os} · ${host.kernel}`}</Descriptions.Item>
        <Descriptions.Item label="CPU / 内存">
          {`${host.cpuCount} 核 / ${formatBytes(host.memTotal)}`}
        </Descriptions.Item>
        <Descriptions.Item label="开机时长">{formatDuration(host.uptime)}</Descriptions.Item>
        <Descriptions.Item label="部署服务" span="filled">
          {host.deployedServices && host.deployedServices.length > 0 ? (
            <span className="services-meta-deployed">
              {host.deployedServices.map((name) => (
                <Tag key={name} variant="filled">
                  {name}
                </Tag>
              ))}
            </span>
          ) : (
            <span className="services-meta-muted">未获取到（Docker 不可达或无 compose 容器）</span>
          )}
        </Descriptions.Item>
      </Descriptions>
    );
  } else if (meta.kind === 'container') {
    const container = meta as ContainerMeta;
    body = (
      <Descriptions column={{ xs: 1, md: 2 }} size="small">
        <Descriptions.Item label="容器名">
          <CopyableText value={container.containerName} fallback="—" />
        </Descriptions.Item>
        <Descriptions.Item label="状态">
          <Tag variant="filled" color={container.state === 'running' ? 'success' : 'error'}>
            {container.state === 'running' ? '运行中' : container.status || container.state}
          </Tag>
        </Descriptions.Item>
        <Descriptions.Item label="镜像">{container.image || '—'}</Descriptions.Item>
        <Descriptions.Item label="重启次数">{container.restartCount}</Descriptions.Item>
        <Descriptions.Item label="端口映射">{formatPorts(container.ports)}</Descriptions.Item>
        <Descriptions.Item label="创建于">{formatDateTime(container.created)}</Descriptions.Item>
        {container.dbVersion && (
          <Descriptions.Item label="数据库版本">{container.dbVersion}</Descriptions.Item>
        )}
        {container.dbStartedAt && (
          <Descriptions.Item label="数据库启动时间">
            {formatDateTime(container.dbStartedAt)}
          </Descriptions.Item>
        )}
      </Descriptions>
    );
  } else if (meta.kind === 'database') {
    const database = meta as DatabaseMeta;
    body = (
      <Descriptions column={{ xs: 1, md: 2 }} size="small">
        <Descriptions.Item label="数据库版本">{database.version ?? '—'}</Descriptions.Item>
        <Descriptions.Item label="数据库启动时间">
          {formatDateTime(database.startedAt)}
        </Descriptions.Item>
        <Descriptions.Item label="说明" span="filled">
          <span className="services-meta-muted">
            当前节点未发现该数据库的容器，以数据库连接信息为准。
          </span>
        </Descriptions.Item>
      </Descriptions>
    );
  } else {
    const process = meta as ProcessMeta;
    body = (
      <Descriptions column={{ xs: 1, md: 2 }} size="small">
        <Descriptions.Item label="PID">{process.pid}</Descriptions.Item>
        <Descriptions.Item label="运行时长">
          {formatDuration(
            process.startedAt
              ? (Date.now() - new Date(process.startedAt).getTime()) / 1000
              : undefined
          )}
        </Descriptions.Item>
        <Descriptions.Item label="内存 RSS">{formatBytes(process.rss)}</Descriptions.Item>
        <Descriptions.Item label="启动命令" span="filled">
          <span className="services-meta-cmd">{process.cmdline || '—'}</span>
        </Descriptions.Item>
      </Descriptions>
    );
  }
  return (
    <PagePanel
      title={service.name}
      description={TYPE_LABELS[service.type] ?? service.type}
      extra={
        <Tag variant="filled" color={STATUS_TAG_COLORS[service.status]}>
          {STATUS_LABELS[service.status]}
        </Tag>
      }
    >
      {body}
    </PagePanel>
  );
}

export function ServicesRuntimePage(): ReactElement {
  const { pathname } = useLocation();
  const monitor = usePlatformServiceMonitor({ refetchInterval: 30_000 });
  const denied = monitor.error?.status === 401 || monitor.error?.status === 403;
  const data = monitor.data;
  const services = useMemo(() => data?.services ?? [], [data]);

  // 默认选中首个可见服务；新到数据不抢走用户已选择的服务
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [removedNotice, setRemovedNotice] = useState<string | null>(null);
  useEffect(() => {
    if (selectedId === null && services.length > 0) setSelectedId(services[0]!.id);
  }, [services, selectedId]);
  useEffect(() => {
    if (selectedId !== null && services.length > 0 && !services.some((s) => s.id === selectedId)) {
      setRemovedNotice(`所选服务 ${selectedId} 已不在当前清单中，已切换为首个服务。`);
      setSelectedId(services[0]!.id);
    }
  }, [services, selectedId]);
  const selected = services.find((service) => service.id === selectedId) ?? null;

  const [range, setRange] = useState<MonitorTimeRange>(DEFAULT_MONITOR_RANGE);
  const option = MONITOR_RANGES[range.key] ?? MONITOR_RANGES[DEFAULT_MONITOR_RANGE.key]!;
  const seconds = range.from !== null && range.to !== null ? range.to - range.from : option.seconds;
  // 刷新节奏按窗口自适应：≤1 分钟 15s / ≤5 分钟 30s / 其余 60s
  const refetchMs = seconds <= 60 ? 15_000 : seconds <= 300 ? 30_000 : 60_000;
  const metrics = useServiceMetricsRange(
    denied ? null : (selected?.id ?? null),
    { seconds, from: range.from, to: range.to },
    { refetchInterval: refetchMs }
  );

  const [enlarged, setEnlarged] = useState<string | null>(null);
  const enlargedMetric = selected?.metrics.find((metric) => metric.key === enlarged) ?? null;
  const rangeLabel =
    range.from !== null && range.to !== null
      ? `${formatDateTime(new Date(range.from * 1000).toISOString())} — ${formatDateTime(
          new Date(range.to * 1000).toISOString()
        )}`
      : `过去 ${option.label}`;

  const mainMetrics = selected?.metrics.filter((metric) => metric.group === 'main') ?? [];
  const moreMetrics = selected?.metrics.filter((metric) => metric.group === 'more') ?? [];
  const metricsDenied = metrics.error?.status === 401 || metrics.error?.status === 403;
  const series = metricsDenied ? undefined : metrics.data?.series;
  const hasAnySample =
    series !== undefined && Object.values(series).some((points) => points.length > 0);
  // 刷新失败但已有数据：保留原曲线并说明上次成功采样
  const metricsStale = Boolean(metrics.error && metrics.data);
  const monitorStale = Boolean(monitor.error && monitor.data);
  const refreshAll = () => {
    void monitor.refetch();
    if (selected) void metrics.refetch();
  };

  const header = (
    <PageHeader
      title="实例与运行时"
      description="当前节点的服务清单、运行元数据与监控指标（只读）。"
      meta={
        data && (
          <Tag variant="filled" color="default">
            节点 {data.node.name}
          </Tag>
        )
      }
      actions={
        !denied && (
          <Button
            aria-label="刷新服务清单与指标"
            title="刷新"
            icon={<RefreshCw size={16} aria-hidden />}
            loading={monitor.isFetching && Boolean(data)}
            onClick={refreshAll}
          />
        )
      }
    />
  );

  if (denied) {
    return (
      <ProPageContainer surface="admin">
        <div className="ops-services-page">
          {header}
          <PagePanel>
            <ContentState
              tone="warning"
              title="无权查看实例与运行时"
              description="当前账号没有查看节点服务监控的权限。"
              actions={
                <ManagementRouteButton variant="outlined" to={rebaseAdminHref('/center', pathname)}>
                  返回平台总览
                </ManagementRouteButton>
              }
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  }

  return (
    <ProPageContainer surface="admin" className="ops-services-monitor-page">
      <div className="ops-services-page">
        {header}
        {monitor.isPending && (
          <PagePanel>
            <Skeleton active paragraph={{ rows: 8 }} />
          </PagePanel>
        )}
        {monitor.error && !data && (
          <PagePanel>
            <ContentState
              tone="error"
              title="服务清单加载失败"
              description="当前无法获取服务信息，请稍后重试。"
              actions={<Button onClick={() => void monitor.refetch()}>重试</Button>}
            />
          </PagePanel>
        )}
        {data && (
          <>
            {monitorStale && (
              <StatusNotice as="div" tone="error" className="ops-services-notice" role="alert">
                刷新失败，当前显示 {formatClock(data.generatedAt)} 的服务清单。
                <Button type="link" size="small" onClick={() => void monitor.refetch()}>
                  重试
                </Button>
              </StatusNotice>
            )}
            {!data.monitoring.available && (
              <StatusNotice as="div" tone="warning" className="ops-services-notice" role="status">
                监控尚未接入，暂时无法获取指标；服务信息仍可查看。请联系服务管理员配置监控采集。
              </StatusNotice>
            )}
            <div className="ops-services-layout">
              <PagePanel
                flush
                title="服务"
                description={`清单更新于 ${formatClock(data.generatedAt)}`}
                className="ops-services-left"
              >
                {services.length === 0 ? (
                  <ContentState
                    title="尚无服务"
                    description="当前节点未返回可监控的服务。"
                    actions={<Button onClick={refreshAll}>刷新</Button>}
                  />
                ) : (
                  <ServiceListPanel
                    services={services}
                    selectedId={selected?.id ?? null}
                    onSelect={(service) => {
                      setRemovedNotice(null);
                      setSelectedId(service.id);
                    }}
                  />
                )}
              </PagePanel>

              <div className="ops-services-detail">
                {removedNotice && (
                  <StatusNotice as="div" tone="info" className="ops-services-notice" role="status">
                    {removedNotice}
                    <Button type="link" size="small" onClick={() => setRemovedNotice(null)}>
                      知道了
                    </Button>
                  </StatusNotice>
                )}
                {selected && (
                  <>
                    <ServiceMetaCard service={selected} />
                    <PagePanel
                      title="监控指标"
                      description={`采样至 ${formatClock(
                        metrics.data?.lastSampleAt ?? data.monitoring.lastSampleAt
                      )}`}
                    >
                      <div className="ops-services-metrics">
                        <TimeRangeBar value={range} onChange={setRange} />
                        {selected.status === 'error' && (
                          <StatusNotice as="div" tone="warning" className="ops-services-notice">
                            监控采集未成功，这不一定表示服务已经停止，运行状态以服务信息为准。
                            {selected.statusReason && ` 原因：${selected.statusReason}`}
                          </StatusNotice>
                        )}
                        {metricsDenied ? (
                          <ContentState title="无权查看服务指标" />
                        ) : metrics.error && !metrics.data ? (
                          <LoadFailure
                            title="指标加载失败"
                            description={metrics.error.message}
                            onRetry={metrics.refetch}
                          />
                        ) : selected.metrics.length === 0 ? (
                          <ContentState
                            title="该服务暂无可用指标"
                            description="此类服务当前不采集监控指标，可在服务信息中查看运行状态。"
                          />
                        ) : (
                          <>
                            <h3 className="ops-services-metrics-title">主要指标</h3>
                            <MetricCardGroup
                              metrics={mainMetrics}
                              series={series}
                              loading={metrics.isFetching}
                              onEnlarge={(metric) => setEnlarged(metric.key)}
                            />
                            {moreMetrics.length > 0 && (
                              <>
                                <h3 className="ops-services-metrics-title">更多指标</h3>
                                <MetricCardGroup
                                  metrics={moreMetrics}
                                  series={series}
                                  loading={metrics.isFetching}
                                  onEnlarge={(metric) => setEnlarged(metric.key)}
                                />
                              </>
                            )}
                            {!metrics.isFetching && !hasAnySample && (
                              <ContentState
                                title="所选时间范围内没有采样"
                                description={
                                  range.from !== null
                                    ? '监控采样仅保留最近一段时间，可改用较短的时间范围。'
                                    : '可调整时间范围或稍后刷新。'
                                }
                                actions={
                                  range.from !== null ? (
                                    <Button onClick={() => setRange(DEFAULT_MONITOR_RANGE)}>
                                      恢复默认时间范围
                                    </Button>
                                  ) : undefined
                                }
                              />
                            )}
                            {metricsStale && (
                              <StatusNotice
                                as="div"
                                tone="error"
                                className="ops-services-notice"
                                role="alert"
                              >
                                刷新失败，保留原曲线。上次成功采样{' '}
                                {formatClock(metrics.data?.lastSampleAt ?? null)}。
                                <Button
                                  type="link"
                                  size="small"
                                  onClick={() => void metrics.refetch()}
                                >
                                  重试
                                </Button>
                              </StatusNotice>
                            )}
                          </>
                        )}
                      </div>
                    </PagePanel>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </div>
      <ChartModal
        open={enlarged !== null && !metricsDenied}
        metric={enlargedMetric}
        points={enlargedMetric ? series?.[enlargedMetric.key] : undefined}
        rangeLabel={rangeLabel}
        onClose={() => setEnlarged(null)}
      />
    </ProPageContainer>
  );
}
