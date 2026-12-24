import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Clock3, HardDrive, RefreshCw, Server } from 'lucide-react';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';
import { useLocation, useSearchParams } from 'react-router-dom';
import {
  Button,
  ContentState,
  CopyableText,
  Modal,
  Progress,
  Skeleton,
  Dropdown,
  Tag
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProPageContainer } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import {
  usePlatformServiceMonitor,
  useServiceMetricsRange,
  type ContainerMeta,
  type MetricsRangePoint,
  type OpsService
} from '@keeco/shared/hooks/platformServiceMonitor';
import {
  ServiceTrend,
  MetricCardGroup,
  windowAverage,
  formatDuration,
  formatMetricValue
} from './ServiceCharts';
import {
  ServiceListPanel,
  SampleTime,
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
import { formatServiceBytes as formatBytes } from './service-bytes';
import './ServicesRuntimePage.css';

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

function ServiceMeta({
  service,
  generatedAt,
  series
}: {
  service: OpsService;
  generatedAt: string;
  series?: Record<string, MetricsRangePoint[]>;
}) {
  const meta = service.meta;
  const fields: [string, ReactNode][] = [];
  if (meta?.kind === 'host') {
    fields.push(
      ['主机名', <CopyableText value={meta.hostname} fallback="—" />],
      ['系统', meta.os + ' · ' + meta.kernel],
      ['CPU / 内存', meta.cpuCount + ' 核 / ' + formatBytes(meta.memTotal)],
      ['开机时长', formatDuration(meta.uptime)],
      ['部署服务', meta.deployedServices?.join('、') || '未获取到部署信息']
    );
  } else if (meta?.kind === 'process') {
    fields.push(
      ['进程编号', meta.pid],
      ['运行时长', formatDuration((Date.now() - Date.parse(meta.startedAt)) / 1000)],
      ['常驻内存', formatBytes(meta.rss)]
    );
    if (meta.cmdline) fields.push(['启动命令', <code>{meta.cmdline}</code>]);
  } else if (meta?.kind === 'database') {
    fields.push(['数据库版本', meta.version ?? '—'], ['启动时间', formatDateTime(meta.startedAt)]);
  } else if (meta?.kind === 'container') {
    fields.push(
      ['容器名', <CopyableText value={meta.containerName} fallback="—" />],
      ['运行状态', meta.state === 'running' ? '正在运行' : meta.status || meta.state],
      ['重启次数', meta.restartCount],
      ['镜像', meta.image],
      ['端口映射', formatPorts(meta.ports)],
      ['创建时间', formatDateTime(meta.created)]
    );
    if (meta.dbVersion) fields.push(['数据库版本', meta.dbVersion]);
    if (meta.dbStartedAt) fields.push(['数据库启动时间', formatDateTime(meta.dbStartedAt)]);
  } else fields.push(['说明', '未获取到容器、宿主或进程信息。']);
  fields.push(['最近采集', <SampleTime at={service.lastSampleAt} generatedAt={generatedAt} />]);
  for (const metric of service.metrics.filter((m) => m.group === 'main')) {
    const avg = windowAverage(series?.[metric.key]);
    if (avg == null) continue;
    fields.push([
      metric.title,
      <div className="services-average">
        {metric.unit === '%' && <Progress showInfo={false} percent={Math.min(100, avg)} />}
        {formatMetricValue(avg, metric.unit)}
      </div>
    ]);
  }
  return (
    <dl className="platform-fields">
      {fields.map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ServiceHeading({
  service,
  context,
  monitor = false
}: {
  service: OpsService;
  context: string;
  monitor?: boolean;
}) {
  const Icon = monitor ? HardDrive : Server;
  return (
    <span className="platform-detail-heading">
      <Icon size={22} aria-hidden />
      <span>
        <strong>{service.name}</strong>
        <small>{context}</small>
      </span>
      <Tag variant="filled" color={STATUS_TAG_COLORS[service.status]}>
        {STATUS_LABELS[service.status]}
      </Tag>
    </span>
  );
}

export function ServicesRuntimePage() {
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const monitor = usePlatformServiceMonitor({ refetchInterval: 30000 });
  const denied = monitor.error?.status === 401 || monitor.error?.status === 403;
  const data = denied ? undefined : monitor.data;
  const services = data?.services ?? [];
  const node = services.find((service) => service.type === 'node');
  const host = node ?? services[0];
  const serviceId = params.get('service');
  const selected = serviceId ? services.find((service) => service.id === serviceId) : host;
  const [range, setRange] = useState<MonitorTimeRange>(DEFAULT_MONITOR_RANGE);
  const option = MONITOR_RANGES[range.key]!;
  const custom = range.from !== null && range.to !== null;
  const seconds = custom ? range.to! - range.from! : option.seconds;
  const metrics = useServiceMetricsRange(
    selected?.metrics.length ? selected.id : null,
    { seconds, from: range.from, to: range.to },
    { refetchInterval: seconds <= 60 ? 15000 : seconds <= 300 ? 30000 : 60000 }
  );
  const [enlarged, setEnlarged] = useState<string | null>(null);
  const metricsDenied = metrics.error?.status === 401 || metrics.error?.status === 403;
  const series = metricsDenied ? undefined : metrics.data?.series;
  const main = selected?.metrics.filter((m) => m.group === 'main') ?? [];
  const metric =
    selected?.metrics.find((m) => m.key === enlarged) ?? main[0] ?? selected?.metrics[0];
  const rangeLabel = custom
    ? formatDateTime(new Date(range.from! * 1000).toISOString()) +
      ' — ' +
      formatDateTime(new Date(range.to! * 1000).toISOString())
    : '最近 ' + option.label;
  const intervalMs = data?.monitoring.intervalMs;
  const isDatabase = (service: OpsService) =>
    service.meta?.kind === 'database' || service.type === 'postgres' || service.type === 'sqlite';
  const go = (service?: OpsService, monitorKey?: string) => {
    const next = new URLSearchParams(params);
    if (service) {
      next.set('service', service.id);
      next.set('view', isDatabase(service) ? 'database' : (service.meta?.kind ?? 'detail'));
    } else {
      next.delete('service');
      next.delete('view');
    }
    setEnlarged(monitorKey ?? null);
    setParams(next, { replace: !service });
  };
  const refresh = () => {
    void monitor.refetch();
    if (selected?.metrics.length) void metrics.refetch();
  };
  const refreshButton = (
    <Button
      aria-label="刷新服务清单与指标"
      title="刷新"
      type="text"
      icon={<RefreshCw size={16} aria-hidden />}
      loading={monitor.isFetching}
      onClick={refresh}
    />
  );
  const rangeBar = <TimeRangeBar value={range} onChange={setRange} />;
  const cards = (modal = false) => (
    <MetricCardGroup
      metrics={main}
      series={series}
      loading={metrics.isFetching}
      active={modal ? metric?.key : undefined}
      onSelect={(m) => setEnlarged(m.key)}
    />
  );
  const chart = (modal = false) =>
    metricsDenied ? (
      <ContentState title="无权查看服务指标" />
    ) : metrics.error && !series ? (
      <LoadFailure
        title="指标加载失败"
        description="暂时无法读取采样。"
        onRetry={metrics.refetch}
      />
    ) : metric ? (
      <ServiceTrend
        metric={metric}
        points={series?.[metric.key]}
        loading={metrics.isFetching}
        enlarged={modal}
        from={metrics.data?.from}
        to={metrics.data?.to}
        relative={!custom && seconds <= 3600}
      />
    ) : null;
  const status = selected?.status === 'error' && (
    <StatusNotice as="div" tone="warning" role="alert">
      监控采集未成功，运行状态以服务信息为准。{selected.statusReason}
    </StatusNotice>
  );
  const details = selected && serviceId && (
    <div className="platform-related services-detail">
      <PagePanel
        title={
          <ServiceHeading
            service={selected}
            context={data!.node.name + ' · ' + (TYPE_LABELS[selected.type] ?? selected.type)}
          />
        }
      >
        {status}
        <ServiceMeta service={selected} generatedAt={data!.generatedAt} series={series} />
        {metricsDenied || (metrics.error && !series) ? chart() : null}
        <div className="services-meta-actions">
          {metric && !metricsDenied && (
            <Button variant="outlined" onClick={() => setEnlarged(metric.key)}>
              监控指标
            </Button>
          )}
          {isDatabase(selected) && node ? (
            <>
              <Button variant="outlined" onClick={() => go()}>
                返回服务实例
              </Button>
              <Button
                type="primary"
                onClick={() => {
                  const first = node.metrics.find((m) => m.group === 'main') ?? node.metrics[0];
                  if (first) go(undefined, first.key);
                  else go(node);
                }}
              >
                查看宿主节点
              </Button>
            </>
          ) : (
            <Button type="primary" onClick={() => go()}>
              返回服务实例
            </Button>
          )}
        </div>
      </PagePanel>
      <PagePanel title="相关信息" extra={refreshButton}>
        <dl className="platform-fields">
          <div>
            <dt>采样范围</dt>
            <dd>{rangeLabel}</dd>
          </div>
          {isDatabase(selected) ? (
            <>
              {intervalMs && (
                <div>
                  <dt>采样间隔</dt>
                  <dd>{formatDuration(intervalMs / 1000)}</dd>
                </div>
              )}
              <div>
                <dt>服务类型</dt>
                <dd>{TYPE_LABELS[selected.type] ?? selected.type}</dd>
              </div>
            </>
          ) : (
            <>
              <div>
                <dt>采集结果</dt>
                <dd>{STATUS_LABELS[selected.status]}</dd>
              </div>
              <div>
                <dt>宿主节点</dt>
                <dd>{data!.node.name}</dd>
              </div>
            </>
          )}
        </dl>
        {services
          .filter((item) => item !== selected && !(item === node && isDatabase(selected)))
          .map((item) => (
            <Button
              type="text"
              className="platform-related-action"
              key={item.id}
              onClick={() => go(item)}
            >
              {item.name}
              <ChevronRight size={16} aria-hidden />
            </Button>
          ))}
      </PagePanel>
    </div>
  );
  return (
    <ProPageContainer surface="admin">
      <div className="ops-services-page">
        {denied ? (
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
        ) : monitor.isPending ? (
          <PagePanel>
            <Skeleton active paragraph={{ rows: 8 }} />
          </PagePanel>
        ) : !data ? (
          <PagePanel>
            <ContentState
              tone="error"
              title="服务清单加载失败"
              description="当前无法获取服务信息，请稍后重试。"
              actions={<Button onClick={refresh}>重试</Button>}
            />
          </PagePanel>
        ) : !selected ? (
          <PagePanel>
            <ContentState
              title={serviceId ? '所选服务已不在当前清单中' : '尚无服务'}
              actions={
                serviceId ? (
                  <Button onClick={() => go()}>返回服务实例</Button>
                ) : (
                  <Button onClick={refresh}>刷新</Button>
                )
              }
            />
          </PagePanel>
        ) : (
          <>
            {monitor.error && (
              <StatusNotice as="div" tone="error" role="alert">
                刷新失败，当前显示 {formatClock(data.generatedAt)} 的服务清单。
                <Button type="link" onClick={refresh}>
                  重试
                </Button>
              </StatusNotice>
            )}
            {!data.monitoring.available && (
              <StatusNotice as="div" tone="warning" role="status">
                监控尚未接入，暂时无法获取指标。请联系服务管理员配置监控采集。
              </StatusNotice>
            )}
            {metrics.error && series && (
              <StatusNotice as="div" tone="error" role="alert">
                刷新失败，保留原曲线。上次采样 {formatClock(metrics.data?.lastSampleAt)}。
                <Button type="link" onClick={() => void metrics.refetch()}>
                  重试
                </Button>
              </StatusNotice>
            )}
            {details || (
              <>
                {status}
                {!metricsDenied && !!main.length && cards()}
                {metric && (
                  <PagePanel
                    className="platform-dashboard-list"
                    title={(TYPE_LABELS[selected.type] ?? selected.name) + ' · ' + metric.title}
                    extra={rangeBar}
                  >
                    {chart()}
                  </PagePanel>
                )}
                <PagePanel
                  flush
                  className="platform-dashboard-list services-list"
                  title="实例状态"
                  extra={refreshButton}
                >
                  <ServiceListPanel
                    services={services}
                    generatedAt={data.generatedAt}
                    onSelect={(service) => {
                      if (service === host && metric && !metricsDenied) setEnlarged(metric.key);
                      else go(service);
                    }}
                  />
                </PagePanel>
              </>
            )}
            <Modal
              open={!!enlarged && !metricsDenied}
              destroyOnHidden
              overlaySize="wide"
              centered
              className="services-monitor-modal"
              title={
                <ServiceHeading
                  service={selected}
                  monitor
                  context={
                    (TYPE_LABELS[selected.type] ?? selected.type) +
                    ' · ' +
                    rangeLabel +
                    '的采样均值'
                  }
                />
              }
              onCancel={() => setEnlarged(null)}
              footer={
                <>
                  <span className="services-latest">
                    <Clock3 size={16} aria-hidden />
                    {intervalMs && <>采样周期 {formatDuration(intervalMs / 1000)} · </>}
                    最近采样 {formatClock(selected.lastSampleAt)}
                  </span>
                  {!serviceId && (
                    <Button presentation="medium-text" type="link" onClick={() => go(selected)}>
                      查看宿主信息
                    </Button>
                  )}
                  <Button type="primary" onClick={() => setEnlarged(null)}>
                    {serviceId ? '返回详情' : '返回实例列表'}
                  </Button>
                </>
              }
            >
              <div className="ops-services-page">
                {cards(true)}
                <div className="services-monitor-toolbar">
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: selected.metrics.map((item) => ({ key: item.key, label: item.title })),
                      selectable: true,
                      selectedKeys: metric ? [metric.key] : [],
                      onClick: ({ key }) => setEnlarged(key)
                    }}
                  >
                    <Button presentation="heading-action" type="text" aria-haspopup="menu">
                      <strong>{metric?.title}</strong>
                      <ChevronDown size={16} aria-hidden />
                    </Button>
                  </Dropdown>
                  {rangeBar}
                </div>
                {chart(true)}
              </div>
            </Modal>
          </>
        )}
      </div>
    </ProPageContainer>
  );
}
