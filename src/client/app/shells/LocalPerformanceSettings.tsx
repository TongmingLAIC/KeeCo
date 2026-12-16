import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ContentState } from '@keeco/components/basic/ContentState';
import { SettingsRow } from '@keeco/components/advanced/PageSkeletons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button } from '@keeco/components/basic';
import { apiGet } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { Activity, Eraser, HardDrive } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { readHostBridge } from '../../shared/host/hostBridge';
import './LocalPerformanceSettings.css';

interface Measurements {
  scope: 'local-backend';
  cpuPercent: number | null;
  memoryBytes: number;
  sampledAt: string;
  storage?: { bytes: number | null; measuredAt: string; incomplete: boolean };
  disk: { freeBytes: number; totalBytes: number; warned: boolean } | null;
}
function formatBytes(value: number | null | undefined) {
  if (value === null || value === undefined) return null;
  const unit = value >= 1024 ** 3 ? 'GB' : 'MB';
  return `${(value / (unit === 'GB' ? 1024 ** 3 : 1024 ** 2)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}
function bytesText(value: number | null | undefined) {
  return formatBytes(value) ?? interfaceCopy('暂不可用');
}
function clampPercent(fraction: number) {
  return Math.min(100, Math.max(0, Math.round(fraction * 100)));
}

/** Every group shares one anatomy: icon tile, body/strong name, right-side action. */
function PerformanceGroup({
  icon: Icon,
  title,
  action,
  children
}: {
  icon: LucideIcon;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="local-performance-group" aria-label={title}>
      <div className="local-performance-group-heading">
        <span className="local-performance-group-icon" aria-hidden="true">
          <Icon size={16} aria-hidden="true" />
        </span>
        <h3>{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/**
 * Usage bar shared by CPU cells and the disk meter. Decorative in tables
 * (the value text carries the number); the disk instance is a progressbar.
 */
function UsageBar({ percent, warned = false }: { percent: number; warned?: boolean }) {
  return (
    <span className="local-performance-bar" aria-hidden="true">
      <span
        className={warned ? 'is-warned' : undefined}
        style={{ transform: `scaleX(${clampPercent(percent / 100) / 100})` }}
      />
    </span>
  );
}

/** One process row: name with meta, CPU with usage bar, memory. */
function ProcessRow({
  name,
  meta,
  cpu,
  cpuPercent,
  memory
}: {
  name: string;
  meta?: ReactNode;
  cpu: ReactNode;
  cpuPercent: number | null;
  memory: string;
}) {
  return (
    <tr>
      <th scope="row">
        <span className="local-performance-process-name">{name}</span>
        {meta && <span className="local-performance-process-meta">{meta}</span>}
      </th>
      <td>
        <span className={`local-performance-value${cpuPercent === null ? ' is-status' : ''}`}>
          {cpu}
        </span>
        {cpuPercent !== null && <UsageBar percent={cpuPercent} />}
      </td>
      <td>
        <span className="local-performance-value">{memory}</span>
      </td>
    </tr>
  );
}

export function LocalPerformanceSettings() {
  useInterfaceLanguage();
  const { user } = useAuth();
  const bridge = readHostBridge();
  const client = useQueryClient();
  const caches = useQuery({
    queryKey: ['desktop-cache-storage'],
    queryFn: () => bridge!.getCacheStorage!(),
    enabled: Boolean(bridge?.getCacheStorage),
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false
  });
  const reveal = useMutation({ mutationFn: () => bridge!.revealDataRoot!() });
  const clearCaches = useMutation({
    mutationFn: () => bridge!.clearCaches!(),
    onSuccess: (result) => client.setQueryData(['desktop-cache-storage'], result),
    onError: () => {
      void caches.refetch();
    }
  });
  const desktop = useQuery({
    queryKey: ['desktop-performance'],
    queryFn: () => bridge!.getPerformance!(),
    enabled: Boolean(bridge?.getPerformance),
    retry: false,
    staleTime: 5000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false
  });
  const query = useQuery({
    queryKey: ['local-performance', authSubjectId(user)],
    queryFn: ({ signal }) => apiGet<Measurements>('/api/v1/system/local-performance', { signal }),
    retry: false,
    staleTime: 5000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false
  });
  const data = query.data;
  const cache = caches.data;
  const cacheTotal =
    cache && cache.httpBytes != null && cache.codeBytes != null
      ? cache.httpBytes + cache.codeBytes
      : null;
  const disk = data?.disk ?? null;
  const diskUsed = disk ? disk.totalBytes - disk.freeBytes : null;
  const diskPercent =
    disk && disk.totalBytes > 0 && diskUsed !== null ? diskUsed / disk.totalBytes : null;
  return (
    <div className="local-performance">
      {desktop.isError && (
        <Alert
          type="info"
          title={interfaceCopy('桌面进程用量暂不可用')}
          action={
            <Button type="text" onClick={() => void desktop.refetch()}>
              {interfaceCopy('重新读取')}
            </Button>
          }
        />
      )}
      {(desktop.data || data || query.isPending) && (
        <PerformanceGroup icon={Activity} title={interfaceCopy('运行占用')}>
          <table className="local-performance-processes">
            <thead>
              <tr>
                <th scope="col" />
                <th scope="col">CPU</th>
                <th scope="col">{interfaceCopy('内存')}</th>
              </tr>
            </thead>
            <tbody>
              {desktop.data && (
                <ProcessRow
                  name={interfaceCopy('桌面界面')}
                  meta={
                    <>
                      {desktop.data.processCount}
                      {interfaceCopy(' 个进程')}
                    </>
                  }
                  cpu={`${desktop.data.cpuPercent.toFixed(1)}%`}
                  cpuPercent={desktop.data.cpuPercent}
                  memory={bytesText(desktop.data.memoryBytes)}
                />
              )}
              {data ? (
                <ProcessRow
                  name={interfaceCopy('本地服务')}
                  cpu={
                    data.cpuPercent === null
                      ? interfaceCopy('采样中…')
                      : `${data.cpuPercent.toFixed(1)}%`
                  }
                  cpuPercent={data.cpuPercent}
                  memory={bytesText(data.memoryBytes)}
                />
              ) : (
                query.isPending && (
                  <ProcessRow
                    name={interfaceCopy('本地服务')}
                    cpu={<span role="status">{interfaceCopy('正在读取…')}</span>}
                    cpuPercent={null}
                    memory="—"
                  />
                )
              )}
            </tbody>
          </table>
        </PerformanceGroup>
      )}
      {query.isError && (
        <ContentState
          title={interfaceCopy('本机用量暂不可用')}
          description={interfaceCopy('请在运行本地服务的 KeeCo 应用中查看。')}
          actions={
            <Button type="text" onClick={() => void query.refetch()}>
              {interfaceCopy('重新读取')}
            </Button>
          }
        />
      )}
      {data && (
        <PerformanceGroup
          icon={HardDrive}
          title={interfaceCopy('磁盘与数据')}
          action={
            bridge?.revealDataRoot ? (
              <Button type="text" loading={reveal.isPending} onClick={() => reveal.mutate()}>
                {interfaceCopy('打开数据目录')}
              </Button>
            ) : undefined
          }
        >
          {(reveal.isSuccess || reveal.isError) && (
            <StatusNotice as="p" tone={reveal.data?.opened ? 'success' : 'error'} role="status">
              {reveal.data?.opened
                ? interfaceCopy('已打开数据目录')
                : interfaceCopy('未能打开数据目录，请稍后重试。')}
            </StatusNotice>
          )}
          {disk && diskPercent !== null && diskUsed !== null && (
            <div className="local-performance-disk">
              <div className="local-performance-disk-heading">
                <span className="local-performance-disk-label">{interfaceCopy('本机磁盘')}</span>
                <span className="local-performance-disk-percent">{clampPercent(diskPercent)}%</span>
              </div>
              <span
                className="local-performance-bar"
                role="progressbar"
                aria-label={interfaceCopy('本机磁盘已用空间')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={clampPercent(diskPercent)}
                aria-valuetext={interfaceCopy('已用 {{v0}} · 剩余 {{v1}}', {
                  v0: bytesText(diskUsed),
                  v1: bytesText(disk.freeBytes)
                })}
              >
                <span
                  className={disk.warned ? 'is-warned' : undefined}
                  style={{ transform: `scaleX(${clampPercent(diskPercent) / 100})` }}
                />
              </span>
              <p className="local-performance-disk-stats">
                {interfaceCopy('已用 {{v0}} · 剩余 {{v1}}', {
                  v0: bytesText(diskUsed),
                  v1: bytesText(disk.freeBytes)
                })}
              </p>
            </div>
          )}
          {disk?.warned && (
            <StatusNotice as="p" tone="warning" role="alert">
              {interfaceCopy('本机磁盘空间不足，请及时释放磁盘空间，以免影响文件保存。')}
            </StatusNotice>
          )}
          <SettingsRow label={interfaceCopy('KeeCo 数据')}>
            <span
              className={`local-performance-value${data.storage?.bytes == null ? ' is-status' : ''}`}
            >
              {data.storage?.bytes != null
                ? bytesText(data.storage.bytes)
                : data.storage?.incomplete
                  ? interfaceCopy('统计中…')
                  : interfaceCopy('暂不可用')}
            </span>
          </SettingsRow>
        </PerformanceGroup>
      )}
      {bridge?.getCacheStorage && (
        <PerformanceGroup
          icon={Eraser}
          title={interfaceCopy('可清理缓存')}
          action={
            bridge.clearCaches ? (
              <Button
                type="text"
                loading={clearCaches.isPending}
                onClick={() => clearCaches.mutate()}
              >
                {interfaceCopy('清理缓存')}
              </Button>
            ) : undefined
          }
        >
          <div className="local-performance-cache">
            <span className="local-performance-cache-label">{interfaceCopy('可释放空间')}</span>
            <span
              className={`local-performance-value is-hero${cacheTotal == null ? ' is-status' : ''}`}
            >
              {cacheTotal == null ? interfaceCopy('暂不可用') : bytesText(cacheTotal)}
            </span>
          </div>
          <p className="local-performance-breakdown">
            {interfaceCopy('网页缓存')} {bytesText(cache?.httpBytes)} · {interfaceCopy('代码缓存')}{' '}
            {bytesText(cache?.codeBytes)}
          </p>
          <p className="local-performance-note">
            {interfaceCopy('不影响账号、草稿、会话与附件。')}
          </p>
          {caches.isError && (
            <p className="local-performance-status" role="status">
              {interfaceCopy('缓存用量读取失败。')}{' '}
              <Button type="text" onClick={() => void caches.refetch()}>
                {interfaceCopy('重新读取')}
              </Button>
            </p>
          )}
          {clearCaches.isError && (
            <StatusNotice as="p" tone="error" className="local-performance-status" role="alert">
              {interfaceCopy('缓存未完全清理，请重试。')}
            </StatusNotice>
          )}
          {clearCaches.isSuccess && (
            <p className="local-performance-status" role="status">
              {interfaceCopy('缓存已清理。')}
            </p>
          )}
        </PerformanceGroup>
      )}
      {data && (
        <p className="local-performance-updated">
          {interfaceCopy('最近更新 ')}
          {new Date(data.sampledAt).toLocaleTimeString(interfaceLocale())}
        </p>
      )}
    </div>
  );
}
