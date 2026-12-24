import { RecordOverlayTitle } from './RecordOverlayTitle';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useContext, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Activity, Gauge, Layers, Monitor } from 'lucide-react';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Disclosure,
  Button,
  ContentState,
  Drawer,
  ListItemButton,
  Skeleton,
  Tag
} from '@keeco/components/basic';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { useMembersGovernance } from '@keeco/shared/hooks';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { formatFullDateTime } from '@keeco/shared/domain';
import { ApiError } from '@keeco/shared/api/errors';
import {
  computerUseApi,
  interactionOpsApi,
  type ComputerUseStatus,
  type InteractionOpsStatus
} from '@keeco/shared/api/interactions';
import { useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { DeviceConsolePage, DeviceStatusTag } from './DeviceConsolePage';
import { useActivityTime } from './useActivityTime';
import { AvailabilityFacts } from './InteractionAvailability';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './InteractionOpsPage.css';

const reapSkipReasonLabels: Record<string, string> = {
  'quiescent-pending': '静默待确认',
  'no-closer': '无法关闭',
  'lease-live': '租约有效',
  'lease-expiry-pending': '租约即将过期',
  'operation-open': '操作进行中',
  'within-grace': '宽限期内'
};

function reapSkipReasonLabel(reason: string) {
  return interfaceCopy(reapSkipReasonLabels[reason] ?? '其他跳过原因');
}

const statusReasonLabels: Record<string, string> = {
  'cas-lost-requested': '资源状态已被其他操作改变',
  'cas-lost-provisioning': '资源状态已被其他操作改变',
  local_host_restarted: '本地宿主已重启'
};

const activationRefusedReasons: Record<string, string> = {
  'resource-closed': '资源已关闭',
  'resource-quarantined': '资源已隔离',
  'resource-unavailable': '资源不可用',
  'activation-open': '已有进行中的激活',
  'activation-missing': '激活记录缺失',
  'quiescent-pending': '静默待确认',
  'transfer-stale': '控制权转移已过期'
};

function statusReasonLabel(reason: string) {
  const colon = reason.indexOf(':');
  const prefix = colon >= 0 ? reason.slice(0, colon) : reason;
  const detail = colon >= 0 ? reason.slice(colon + 1) : '';
  if (prefix === 'cleanup-leftovers') return `${interfaceCopy('清理残留')}：${detail}`;
  if (prefix === 'activation-refused')
    return `${interfaceCopy('激活被拒绝')}：${interfaceCopy(
      activationRefusedReasons[detail] ?? '资源暂不可用'
    )}`;
  if (prefix === 'provider-open-failed') return `${interfaceCopy('打开资源失败')}：${detail}`;
  if (prefix === 'provider-close-failed') return `${interfaceCopy('关闭资源失败')}：${detail}`;
  return interfaceCopy(statusReasonLabels[reason] ?? '状态原因未识别');
}

const labels: Record<string, string> = {
  requested: '已请求',
  provisioning: '准备中',
  ready: '就绪',
  active: '使用中',
  draining: '释放中',
  quarantined: '隔离',
  unavailable: '不可用',
  closed: '已关闭',
  accepted: '已接收',
  dispatched: '已派发',
  executing: '执行中',
  awaiting_verification: '待验证',
  settled: '已结算',
  unknown: '未知',
  archived: '已归档',
  browser: '浏览器',
  computer: '桌面',
  info: '信息',
  warn: '警告',
  error: '错误'
};

function resourceStatusLabel(status: string) {
  return labels[status] ?? '未知状态';
}

function resourceKindLabel(kind: string) {
  return labels[kind] ?? '其他资源类型';
}

function eventLevelLabel(level: string) {
  return labels[level] ?? '未知级别';
}

function shortId(id: string) {
  return id.length > 16 ? id.slice(0, 8) + '…' + id.slice(-4) : id;
}

function Identifier({ value }: { value: string }) {
  return (
    <span title={value} aria-label={value}>
      {shortId(value)}
    </span>
  );
}

type Resource = InteractionOpsStatus['resources']['live'][number];
const statusColors: Record<string, string> = {
  requested: 'default',
  provisioning: 'processing',
  ready: 'success',
  active: 'processing',
  draining: 'processing',
  quarantined: 'error',
  unavailable: 'error',
  closed: 'default'
};
const resourceName = (row: Resource) => resourceKindLabel(row.kind) + '资源';
const statusTag = (row: Resource) => (
  <DeviceStatusTag color={statusColors[row.status] ?? 'default'}>
    {resourceStatusLabel(row.status)}
  </DeviceStatusTag>
);

function useOwnerNames() {
  const members = useMembersGovernance({ retry: false, refetchOnWindowFocus: false });
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const member of members.data?.members ?? []) {
      if (member.accountId) names.set(member.accountId, member.displayName || member.email);
    }
    return names;
  }, [members.data]);
}

function ResourceList({
  resources,
  owners,
  selected,
  onOpen
}: {
  resources: Resource[];
  owners: Map<string, string>;
  selected: string;
  onOpen: (id: string) => void;
}) {
  const activityTime = useActivityTime();
  if (!resources.length)
    return <ContentState icon={<Layers size={32} aria-hidden />} title="当前企业没有存活资源" />;
  const columns = [
    {
      title: '资源',
      key: 'resource',
      render: (row: Resource) => (
        <div className="device-console-stack">
          <ListItemButton
            variant="cell"
            className="device-console-name"
            aria-label={`查看${resourceName(row)} ${shortId(row.resourceId)}`}
            onClick={(event) => {
              event.stopPropagation();
              onOpen(row.resourceId);
            }}
          >
            <span className="device-registry-label">
              <Monitor size={18} aria-hidden />
              {resourceName(row)}
            </span>
          </ListItemButton>
          <span className="device-console-secondary">
            <Identifier value={row.resourceId} />
          </span>
        </div>
      )
    },
    {
      title: '归属成员',
      key: 'owner',
      render: (row: Resource) =>
        owners.get(row.ownerAccountId) ?? <Identifier value={row.ownerAccountId} />
    },
    {
      title: '创建时间',
      key: 'created',
      render: (row: Resource) => (
        <time dateTime={row.createdAt} title={formatFullDateTime(row.createdAt)}>
          {activityTime(row.createdAt)}
        </time>
      )
    },
    {
      title: '更新时间',
      key: 'updated',
      render: (row: Resource) => (
        <time dateTime={row.updatedAt} title={formatFullDateTime(row.updatedAt)}>
          {activityTime(row.updatedAt)}
        </time>
      )
    },
    {
      title: '状态',
      key: 'status',
      render: (row: Resource) =>
        row.statusReason ? (
          <div className="device-console-stack">
            <span>{statusTag(row)}</span>
            <span className="device-console-secondary">{statusReasonLabel(row.statusReason)}</span>
          </div>
        ) : (
          statusTag(row)
        )
    }
  ];
  return (
    <table className="device-console-table" aria-label="存活资源">
      <thead>
        <tr>
          {columns.map((column) => (
            <th scope="col" key={column.key}>
              {column.title}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {resources.map((row) => (
          <tr
            key={row.resourceId}
            data-row-link
            data-selected={row.resourceId === selected || undefined}
            onClick={() => onOpen(row.resourceId)}
          >
            {columns.map((column) => (
              <td key={column.key}>
                <span className="device-console-cell-label" aria-hidden>
                  {column.title}
                </span>
                {column.render(row)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ResourceDetail({ row, owner }: { row: Resource; owner?: string }) {
  return (
    <>
      <p className="device-console-caption">
        {owner ?? shortId(row.ownerAccountId)} · 更新于 {formatFullDateTime(row.updatedAt)}
      </p>
      <FieldGrid
        columns={1}
        items={[
          { label: '归属成员', value: owner || shortId(row.ownerAccountId) },
          { label: '资源类型', value: resourceKindLabel(row.kind) },
          { label: '资源 ID', value: row.resourceId, copy: true },
          { label: '更新时间', value: formatFullDateTime(row.updatedAt) },
          { label: '资源状态', value: statusTag(row) },
          row.statusReason && {
            label: '状态原因',
            value: statusReasonLabel(row.statusReason)
          },
          { label: '账号 ID', value: row.ownerAccountId, copy: true },
          { label: '工作区 ID', value: row.workspaceId, copy: true },
          { label: '创建时间', value: formatFullDateTime(row.createdAt) }
        ]}
      />
    </>
  );
}

export default function TenantInteractionOpsPage() {
  const { tid } = useAdminRouteQuery();
  const user = useContext(AuthContext)?.user;
  const client = useQueryClient();
  const queryKey = ['interaction-ops', tid, user?.id];
  const gatesKey = ['interaction-ops-gates', tid, user?.id];
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<InteractionOpsStatus | null> => {
      try {
        return await interactionOpsApi.status(signal);
      } catch (error) {
        if (error instanceof ApiError && [401, 403].includes(error.status))
          client.setQueryData(queryKey, null);
        throw error;
      }
    },
    retry: false
  });
  const gatesQuery = useQuery({
    queryKey: gatesKey,
    queryFn: async ({ signal }): Promise<ComputerUseStatus | null> => {
      try {
        return await computerUseApi.status(signal);
      } catch (error) {
        if (error instanceof ApiError && [401, 403].includes(error.status))
          client.setQueryData(gatesKey, null);
        throw error;
      }
    },
    retry: false
  });
  const denied = query.error instanceof ApiError && [401, 403].includes(query.error.status);
  const gatesDenied =
    gatesQuery.error instanceof ApiError && [401, 403].includes(gatesQuery.error.status);
  const status = denied ? undefined : query.data;
  const owners = useOwnerNames();
  const [search, setSearch] = useSearchParams();
  const resourceId = search.get('resource') ?? '';
  const setResource = (id: string) =>
    setSearch((current) => {
      const next = new URLSearchParams(current);
      if (id) next.set('resource', id);
      else next.delete('resource');
      return next;
    });
  const resource = status?.resources.live.find((row) => row.resourceId === resourceId);
  const gates = gatesDenied ? null : (gatesQuery.data ?? null);
  const refresh = () => {
    void query.refetch();
    void gatesQuery.refetch();
  };
  return (
    <DeviceConsolePage
      title="浏览器与桌面"
      description="查看本企业浏览器与桌面资源的容量、运行条件和恢复清扫。"
      active="ops"
      onRefresh={status ? refresh : undefined}
      loading={query.isFetching || gatesQuery.isFetching}
    >
      {query.error && status ? (
        <StatusNotice
          as="div"
          tone="error"
          role="alert"
          className="device-console-notice"
          actions={
            <Button type="link" loading={query.isFetching} onClick={refresh}>
              重试
            </Button>
          }
        >
          刷新失败，已保留上次结果
        </StatusNotice>
      ) : query.error ? (
        <PagePanel>
          <ContentState
            title={denied ? '无权查看交互运行状态' : '无法加载浏览器与桌面'}
            tone="error"
            description={
              denied ? '请确认当前账号的管理授权。' : '当前无法读取运行状态，请稍后重试。'
            }
            actions={
              <Button type="primary" onClick={refresh}>
                重试
              </Button>
            }
          />
        </PagePanel>
      ) : null}
      {!status && query.isPending && (
        <PagePanel>
          <div role="status" aria-label="正在加载浏览器与桌面">
            <Skeleton active title={false} paragraph={{ rows: 4 }} />
          </div>
        </PagePanel>
      )}
      {status && (
        <OpsSnapshot
          status={status}
          gates={gatesQuery.isPending ? undefined : gates}
          readAt={query.dataUpdatedAt}
          owners={owners}
          selected={resourceId}
          onOpen={setResource}
        />
      )}
      <Drawer
        overlaySize="standard"
        title={
          <RecordOverlayTitle icon={Monitor}>
            资源详情
            {resource && (
              <span role="heading" aria-level={3} className="device-console-subtitle">
                {resourceName(resource)}
              </span>
            )}
          </RecordOverlayTitle>
        }
        rootClassName="device-console-detail"
        footer={
          <div className="device-console-footer">
            <Button color="primary" variant="filled" onClick={() => setResource('')}>
              取消
            </Button>
            <Button type="primary" onClick={() => setResource('')}>
              完成
            </Button>
          </div>
        }
        open={Boolean(resourceId && status)}
        destroyOnHidden
        onClose={() => setResource('')}
      >
        {resource ? (
          <ResourceDetail row={resource} owner={owners.get(resource.ownerAccountId)} />
        ) : (
          <ContentState
            title="这个资源已不在存活列表中"
            description="它可能已被回收或关闭。"
            actions={<Button onClick={() => setResource('')}>返回资源列表</Button>}
          />
        )}
      </Drawer>
    </DeviceConsolePage>
  );
}

function OpsSnapshot({
  status,
  gates,
  readAt,
  owners,
  selected,
  onOpen
}: {
  status: InteractionOpsStatus;
  gates: ComputerUseStatus | null | undefined;
  readAt: number;
  owners: Map<string, string>;
  selected: string;
  onOpen: (id: string) => void;
}) {
  const { capacity, sweep, resources, operations, events } = status;
  const full = capacity.live >= capacity.maxLive;
  const lastScan = sweep.lastScan;
  const lastReap = sweep.lastReap;
  const resourceTotal = resources.counts.reduce((sum, row) => sum + row.count, 0);
  const operationTotal = operations.counts.reduce((sum, row) => sum + row.count, 0);
  return (
    <>
      <MetricGrid label="运行概况">
        <MetricCard
          label="节点容量"
          icon={Gauge}
          tone={full ? 'warning' : 'neutral'}
          value={capacity.live}
          unit={'/ ' + capacity.maxLive}
          meta={full ? '容量已满，新建资源将被拒绝' : '隔离资源仍计入容量'}
        />
        <MetricCard
          label="资源"
          icon={Layers}
          value={resourceTotal}
          unit="个"
          meta={
            resources.counts
              .map(({ status, count }) => resourceStatusLabel(status) + ' ' + count)
              .join(' · ') || '暂无资源'
          }
        />
        <MetricCard
          label="操作"
          icon={Activity}
          value={operationTotal}
          unit="次"
          meta={
            operations.counts
              .map(({ state, count }) => resourceStatusLabel(state) + ' ' + count)
              .join(' · ') || '暂无操作'
          }
        />
      </MetricGrid>
      {sweep.lastFailure && (
        <StatusNotice as="div" tone="error" role="alert" className="device-console-notice">
          最近一次清扫失败：
          {formatFullDateTime(sweep.lastFailure.at) + ' · ' + sweep.lastFailure.message}
        </StatusNotice>
      )}
      <PagePanel title="存活资源" flush>
        <ResourceList
          resources={resources.live}
          owners={owners}
          selected={selected}
          onOpen={onOpen}
        />
        {resources.live.length > 0 && (
          <p className="device-console-footnote">当前显示 {resources.live.length} 条记录</p>
        )}
      </PagePanel>
      <div className="device-ops-columns">
        <PagePanel
          title="运行条件"
          description={
            <>
              本节点 <Identifier value={capacity.nodeId} /> · 读取于{' '}
              {formatFullDateTime(new Date(readAt).toISOString())}
            </>
          }
        >
          {gates !== undefined ? (
            <AvailabilityFacts className="device-console-facts" status={gates} />
          ) : (
            <Skeleton active title={false} paragraph={{ rows: 3 }} />
          )}
        </PagePanel>
        <PagePanel title="恢复清扫" description="隔离资源仍计入容量；服务重启后清扫统计重置。">
          <dl className="device-console-facts">
            <dt>清扫计划</dt>
            <dd>
              {sweep.sweepEnabled
                ? sweep.intervalMs
                  ? '每 ' + sweep.intervalMs / 1000 + ' 秒'
                  : '已启用'
                : '已停用'}
            </dd>
            <dt>最近清扫</dt>
            <dd>{sweep.lastScanAt ? formatFullDateTime(sweep.lastScanAt) : '本进程尚未清扫'}</dd>
            <dt>执行驱动</dt>
            <dd>{sweep.providerComposed ? '已接入' : '未接入'}</dd>
            <dt>计入容量</dt>
            <dd>{capacity.countedStatuses.map(resourceStatusLabel).join('、')}</dd>
          </dl>
          {(lastScan || lastReap) && (
            <Disclosure className="device-ops-sweep">
              <Disclosure.Summary>最近一次清扫结果</Disclosure.Summary>
              <dl className="device-console-facts">
                {lastScan && (
                  <>
                    <dt>扫描</dt>
                    <dd>
                      过期租约 {lastScan.expiredLeases} · 未知操作 {lastScan.unknownOperations} ·
                      归档 {lastScan.archivedOperations} · 静默待确认{' '}
                      {lastScan.quiescentPendingSurfaces} · 日志确认 {lastScan.settledFromJournal}
                    </dd>
                  </>
                )}
                {lastReap && (
                  <>
                    <dt>回收</dt>
                    <dd>
                      候选 {lastReap.candidates} · 回收 {lastReap.reaped} · 隔离{' '}
                      {lastReap.quarantined}
                    </dd>
                    {/* The scan block dates its own run; the reap block must keep
                        when it ran and which resources it skipped on purpose. */}
                    {sweep.lastReapAt && (
                      <>
                        <dt>回收时间</dt>
                        <dd>
                          <time dateTime={sweep.lastReapAt}>
                            {formatFullDateTime(sweep.lastReapAt)}
                          </time>
                        </dd>
                      </>
                    )}
                    {lastReap.skipped.length > 0 && (
                      <>
                        <dt>跳过</dt>
                        <dd>
                          {lastReap.skipped
                            .map((s) => `${s.resourceId} · ${reapSkipReasonLabel(s.reason)}`)
                            .join('；')}
                        </dd>
                      </>
                    )}
                  </>
                )}
              </dl>
            </Disclosure>
          )}
        </PagePanel>
      </div>
      <PagePanel title="最近诊断" flush>
        {events.length ? (
          <ul className="device-ops-events">
            {events.map((event, i) => (
              <li key={event.time + ':' + event.name + ':' + i}>
                <Tag
                  color={
                    event.level === 'error'
                      ? 'error'
                      : event.level === 'warn'
                        ? 'warning'
                        : 'default'
                  }
                  variant="filled"
                >
                  {eventLevelLabel(event.level)}
                </Tag>
                <span title={event.name}>{event.message || event.name}</span>
                <time dateTime={event.time} title={formatFullDateTime(event.time)}>
                  {formatFullDateTime(event.time).slice(5)}
                </time>
              </li>
            ))}
          </ul>
        ) : (
          <ContentState icon={<Activity size={32} aria-hidden />} title="暂无诊断事件" />
        )}
      </PagePanel>
    </>
  );
}
