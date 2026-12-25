import { useEffect, useRef, useState } from 'react';
import {
  Box,
  ChevronRight,
  Container,
  RefreshCw,
  SquareTerminal,
  TriangleAlert
} from 'lucide-react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ContentState,
  Drawer,
  ListItemButton,
  Table,
  Tag,
  Tooltip
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProPageContainer } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { formatFullDateTime } from '@keeco/shared/domain';
import { useSandboxDetail, useSandboxDiagnose, useSandboxFleet } from '@keeco/shared/hooks';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';
import {
  checkLabels,
  kindLabels,
  networkLabels,
  providerLabels,
  readLaneDetail,
  readLaneDiagnosis,
  readLanes,
  type LaneDiagnosis,
  type LaneSummary
} from './sandboxWire';
import './PlatformSandboxesPage.css';

const label = (labels: Record<string, string>, value: string, fallback: string) =>
  labels[value] ?? (value ? fallback : '—');
const denied = (status?: number) => status === 401 || status === 403;

function LaneFailure({ forbidden, retry }: { forbidden: boolean; retry: () => void }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <PagePanel className="platform-lane-state">
      <ContentState
        tone="warning"
        icon={<TriangleAlert size={32} aria-hidden />}
        title={forbidden ? '当前账号没有查看权限' : '暂时无法读取运行状态'}
        description={
          forbidden
            ? '请联系平台管理员开通权限，再重新加载。'
            : '未能加载隔离环境列表。请检查连接后重试。'
        }
        actions={
          <>
            {forbidden && (
              <Button
                variant="outlined"
                onClick={() => navigate(rebaseAdminHref('/center', pathname))}
              >
                返回首页
              </Button>
            )}
            <Button type="primary" onClick={retry}>
              重新加载
            </Button>
          </>
        }
      />
    </PagePanel>
  );
}

export default function PlatformSandboxesPage() {
  const fleet = useSandboxFleet('platform');
  const lanes = fleet.data && readLanes(fleet.data);
  return (
    <ProPageContainer surface="admin">
      {denied(fleet.error?.status) || (fleet.error && !lanes) || lanes === null ? (
        <LaneFailure forbidden={denied(fleet.error?.status)} retry={() => void fleet.refetch()} />
      ) : !lanes ? (
        <PagePanel>
          <ContentState busy title="正在读取隔离环境" />
        </PagePanel>
      ) : !lanes.length ? (
        <PagePanel className="platform-lane-state">
          <ContentState
            icon={<Box size={32} aria-hidden />}
            title="未配置执行隔离通道"
            description="当前宿主没有启用隔离执行通道。"
            actions={<Button onClick={() => void fleet.refetch()}>重新加载</Button>}
          />
        </PagePanel>
      ) : (
        lanes.map((lane) => (
          <ExecutionLane
            key={lane.id}
            lane={lane}
            laneCount={lanes.length}
            stale={Boolean(fleet.error)}
            refresh={() => void fleet.refetch()}
          />
        ))
      )}
    </ProPageContainer>
  );
}

type LaneView = 'detail' | 'diagnosis' | 'capabilities' | 'diagnosis-error';
type Diagnostic = { result: LaneDiagnosis; at: string; lastSuccess?: string };

function ExecutionLane({
  lane,
  laneCount,
  stale,
  refresh
}: {
  lane: LaneSummary;
  laneCount: number;
  stale: boolean;
  refresh: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const detailQuery = useSandboxDetail('platform', lane.id);
  const diagnose = useSandboxDiagnose('platform');
  const [diagnosis, setDiagnosis] = useState<Diagnostic>();
  const data = detailQuery.data && readLaneDetail(detailQuery.data);
  const detail = data?.id === lane.id ? data : undefined;
  const provider = detail?.provider || lane.provider;
  const capabilities = detail?.capabilities ?? lane.capabilities;
  const title = label(kindLabels, lane.kind, '其他隔离通道类型');
  const view = params.get('view');
  const selected = params.get('sandbox');
  const visible = selected === lane.id;
  const showDiagnosis = view === 'diagnosis' && !!diagnosis;
  const showTools = view === 'capabilities';
  const pendingView = useRef(false);
  useEffect(() => {
    pendingView.current = false;
  }, [view, selected]);
  const select = (next?: LaneView) => {
    setParams(
      (current) => {
        const copy = new URLSearchParams(current);
        if (next) copy.set('sandbox', lane.id);
        else copy.delete('sandbox');
        if (next && next !== 'detail') copy.set('view', next);
        else copy.delete('view');
        return copy;
      },
      { replace: Boolean(selected) }
    );
  };
  const reload = () => {
    refresh();
    void detailQuery.refetch();
  };
  if (denied(detailQuery.error?.status) || denied(diagnose.error?.status))
    return (
      <LaneFailure
        forbidden
        retry={() => {
          refresh();
          setDiagnosis(undefined);
          void detailQuery.refetch().then((response) => {
            if (response.isSuccess) diagnose.reset();
          });
        }}
      />
    );

  const run = () => {
    if (diagnose.isPending) return;
    pendingView.current = true;
    diagnose.mutate(lane.id, {
      onSuccess: (body) => {
        const result = readLaneDiagnosis(body);
        if (
          !result ||
          result.id !== lane.id ||
          Object.keys(checkLabels).some(
            (name) => !result.checks.some((check) => check.name === name)
          )
        ) {
          if (pendingView.current) select('diagnosis-error');
          return;
        }
        const at = new Date().toISOString();
        setDiagnosis((previous) => ({
          result,
          at,
          lastSuccess: result.checks.every((check) => check.status === 'ok')
            ? at
            : previous?.lastSuccess
        }));
        if (pendingView.current) select('diagnosis');
      },
      onError: (error) => {
        if (pendingView.current && !denied(error.status)) select('diagnosis-error');
      }
    });
  };
  if (visible && view === 'diagnosis-error')
    return (
      <PagePanel className="platform-lane-state">
        <ContentState
          tone="error"
          title="未能获取本次诊断结果"
          icon={<TriangleAlert size={32} aria-hidden />}
          description={
            <>
              宿主暂未响应。检查连接后重新运行诊断。
              <dl className="platform-fields platform-lane-facts">
                <div>
                  <dt>所在通道</dt>
                  <dd>{title}</dd>
                </div>
                {diagnosis?.lastSuccess && (
                  <div>
                    <dt>最近成功</dt>
                    <dd>{formatFullDateTime(diagnosis.lastSuccess)}</dd>
                  </div>
                )}
              </dl>
            </>
          }
          actions={
            <>
              <Button variant="outlined" onClick={() => select()}>
                返回列表
              </Button>
              <Button type="primary" loading={diagnose.isPending} onClick={run}>
                重新诊断
              </Button>
            </>
          }
        />
      </PagePanel>
    );
  const checks = diagnosis?.result.checks ?? [];
  const passed = checks.length > 0 && checks.every((check) => check.status === 'ok');
  const status = lane.status === 'active' ? '运行中' : lane.status ? '其他状态' : '状态未知';
  const isolation = detail?.osIsolation ?? provider === 'os-isolated-process';
  const network = detail?.networkPolicy
    ? label(networkLabels, detail.networkPolicy, '其他网络策略')
    : '—';
  const showCheck = () => (diagnosis ? select('diagnosis') : void run());
  const showList = () => select('capabilities');
  const capabilityLink = (
    <Button type="link" className="platform-lane-link" onClick={showList}>
      查看列表 <ChevronRight size={16} aria-hidden />
    </Button>
  );
  const rows = [
    {
      name: '运行方式',
      description: label(providerLabels, provider, '其他运行方式'),
      state: status,
      color: lane.status === 'active' ? 'processing' : 'default',
      action: '查看详情',
      open: () => select('detail')
    },
    ...[
      { key: 'os-isolation', description: isolation ? '每次调用独立运行' : '未启用系统级隔离' },
      { key: 'network-policy', description: network },
      { key: 'cleanup', description: '终止进程并移除临时目录' }
    ].map(({ key, description }) => {
      const check = checks.find((c) => c.name === key);
      const verified = key === 'os-isolation' && isolation;
      const ok = check ? check.status === 'ok' : verified;
      return {
        name: checkLabels[key]!.title,
        description,
        state: ok ? (key === 'cleanup' ? '已通过' : '已验证') : check ? '需关注' : '待诊断',
        color: ok ? 'success' : check ? 'warning' : 'default',
        action: diagnosis ? '查看诊断' : '运行诊断',
        open: showCheck
      };
    }),
    {
      name: '可调用能力',
      description: `已注册 ${capabilities.length} 项能力`,
      state: capabilities.length ? '可用' : '未注册',
      color: capabilities.length ? 'success' : 'default',
      action: '查看列表',
      open: showList
    },
    {
      name: '最近诊断',
      description: diagnosis ? formatFullDateTime(diagnosis.at) : '尚未运行诊断',
      state: diagnosis ? (passed ? '全部通过' : '需关注') : '待诊断',
      color: diagnosis ? (passed ? 'success' : 'warning') : 'default',
      action: diagnosis ? '重新诊断' : '运行诊断',
      open: run
    }
  ];
  return (
    <>
      <PagePanel
        flush
        title={title}
        className="platform-lane-list"
        extra={
          <>
            <Button
              type="text"
              aria-label="刷新隔离环境"
              title="刷新"
              icon={<RefreshCw size={16} aria-hidden />}
              onClick={reload}
            />
            <Button type="primary" loading={diagnose.isPending} onClick={run}>
              运行诊断
            </Button>
          </>
        }
      >
        {(stale || detailQuery.error || (detailQuery.data && !detail)) && (
          <StatusNotice tone="error" as="div" role="alert">
            部分隔离环境信息未能更新。
            <Button type="link" onClick={reload}>
              重试
            </Button>
          </StatusNotice>
        )}
        <Table
          rowKey="name"
          pagination={false}
          scroll={{ x: 620 }}
          dataSource={rows}
          columns={[
            {
              title: '检查项',
              width: '32.3%',
              render: (_, row) => (
                <ListItemButton variant="cell" className="platform-lane-name" onClick={row.open}>
                  <SquareTerminal size={18} aria-hidden />
                  {row.name}
                </ListItemButton>
              )
            },
            { title: '说明', dataIndex: 'description', width: '23.4%' },
            {
              title: '状态',
              width: '22%',
              render: (_, row) => (
                <Tag variant="filled" color={row.color}>
                  {row.state}
                </Tag>
              )
            },
            {
              title: '操作',
              render: (_, row) => (
                <Button type="link" aria-label={row.action + ' · ' + row.name} onClick={row.open}>
                  {row.action}
                </Button>
              )
            }
          ]}
        />
        <div className="platform-table-footer">当前显示 {rows.length} 条记录</div>
      </PagePanel>
      {selected && (visible || laneCount === 1) && (
        <Drawer
          open
          onClose={() => select()}
          rootClassName="keeco-platform-drawer platform-lane-drawer"
          destroyOnHidden
          title={
            <div className="platform-detail-heading">
              <Container size={20} aria-hidden />
              <div>
                <strong>
                  {showTools ? '可调用能力' : showDiagnosis ? '诊断结果' : '隔离环境详情'}
                </strong>
                <small>
                  {showDiagnosis ? (passed ? '全部检查已通过' : '部分检查需要关注') : title}
                </small>
              </div>
            </div>
          }
          extra={
            !showDiagnosis &&
            !showTools &&
            visible && (
              <Tag color="processing" variant="filled">
                {status}
              </Tag>
            )
          }
          footer={
            <>
              <Button variant="outlined" onClick={() => select()}>
                关闭
              </Button>
              {visible &&
                (showTools || showDiagnosis ? (
                  <Button type="primary" onClick={() => select('detail')}>
                    返回详情
                  </Button>
                ) : (
                  <Button type="primary" loading={diagnose.isPending} onClick={run}>
                    运行诊断
                  </Button>
                ))}
            </>
          }
        >
          {!visible ? (
            <ContentState
              tone="warning"
              title="隔离环境不存在"
              actions={<Button onClick={() => select()}>返回列表</Button>}
            />
          ) : showTools ? (
            <>
              <p>{capabilities.length} 项能力 · 只读</p>
              <dl className="platform-fields">
                {capabilities.map((tool) => (
                  <div key={tool}>
                    <dt>{tool}</dt>
                    <dd>已注册</dd>
                  </div>
                ))}
              </dl>
            </>
          ) : showDiagnosis && diagnosis ? (
            <>
              <p>
                {title} · {checks.length} 项检查
              </p>
              <dl className="platform-fields">
                {checks.map((check) => {
                  const copy = checkLabels[check.name];
                  const ok = check.status === 'ok';
                  return (
                    <div key={check.name}>
                      <dt>{copy?.title ?? check.name}</dt>
                      <dd>
                        <Tooltip title={copy ? (ok ? copy.ok : copy.degraded) : check.detail}>
                          <Tag variant="filled" color={ok ? 'processing' : 'warning'}>
                            {ok ? '已通过' : '需关注'}
                          </Tag>
                        </Tooltip>
                        {!ok && <p>{copy?.degraded ?? check.detail}</p>}
                      </dd>
                    </div>
                  );
                })}
                <div>
                  <dt>检查时间</dt>
                  <dd>{formatFullDateTime(diagnosis.at)}</dd>
                </div>
                <div>
                  <dt>注册能力</dt>
                  <dd>{capabilityLink}</dd>
                </div>
              </dl>
              {checks.some((check) => check.name === 'cleanup' && check.status === 'ok') && (
                <StatusNotice tone="success" as="p">
                  {checkLabels.cleanup!.ok}
                </StatusNotice>
              )}
            </>
          ) : detailQuery.isLoading ? (
            <ContentState busy title="正在读取隔离环境" />
          ) : !detail || detailQuery.error ? (
            <ContentState
              tone="error"
              title="隔离环境读取失败"
              actions={<Button onClick={reload}>重试</Button>}
            />
          ) : (
            <>
              <p>当前宿主配置了 {laneCount} 条隔离通道。</p>
              <dl className="platform-fields">
                <div>
                  <dt>运行方式</dt>
                  <dd>{label(providerLabels, provider, '其他运行方式')}</dd>
                </div>
                <div>
                  <dt>系统级隔离</dt>
                  <dd>
                    {detail.osIsolation == null ? (
                      '—'
                    ) : (
                      <Tag variant="filled" color={isolation ? 'processing' : 'warning'}>
                        {isolation ? '已验证' : '未验证'}
                      </Tag>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>网络策略</dt>
                  <dd>{network}</dd>
                </div>
                <div>
                  <dt>通道标识</dt>
                  <dd>{lane.id}</dd>
                </div>
                <div>
                  <dt>可调用能力</dt>
                  <dd>{capabilityLink}</dd>
                </div>
                <div>
                  <dt>修复预览</dt>
                  <dd>当前宿主未接入沙箱集群</dd>
                </div>
              </dl>
              <StatusNotice as="p" tone="info">
                诊断只读取当前状态，不会修改执行通道。
              </StatusNotice>
            </>
          )}
        </Drawer>
      )}
    </>
  );
}
