import { useState } from 'react';
import { Box, RefreshCw, Stethoscope } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { App, Button, ContentState, Drawer, Table, Tag, Tooltip } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { formatFullDateTime } from '@keeco/shared/domain';
import { useSandboxDetail, useSandboxDiagnose, useSandboxFleet } from '@keeco/shared/hooks';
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

const FLEET_UNAVAILABLE = '当前版本暂不支持：宿主没有接入沙箱集群，只有一条执行隔离通道。';

function StatusTag({ status }: { status: string }) {
  return status === 'active' ? (
    <Tag variant="filled" color="success">
      运行中
    </Tag>
  ) : (
    <Tag variant="filled">{status || '状态未知'}</Tag>
  );
}

function IsolationTag({ provider }: { provider: string }) {
  return provider === 'os-isolated-process' ? (
    <Tag variant="filled" color="success">
      系统级隔离
    </Tag>
  ) : (
    <Tag variant="filled" color="warning">
      未验证隔离
    </Tag>
  );
}

const label = (labels: Record<string, string>, value: string) => labels[value] ?? (value || '—');

export default function PlatformSandboxesPage() {
  const [params, setParams] = useSearchParams();
  const selected = params.get('sandbox')?.trim() || null;
  const fleet = useSandboxFleet('platform');
  const lanes = fleet.data ? readLanes(fleet.data as unknown) : undefined;
  const select = (id: string | null) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (id) next.set('sandbox', id);
        else next.delete('sandbox');
        return next;
      },
      { replace: !id }
    );
  const status = fleet.error?.status;

  return (
    <ProPageContainer surface="admin">
      <div className="platform-sandboxes">
        <PageHeader
          title="Sandbox 治理"
          description="查看宿主上执行不可信工具的隔离环境，并运行诊断。"
          actions={
            <Button
              aria-label="刷新隔离环境"
              title="刷新"
              icon={<RefreshCw size={16} aria-hidden />}
              loading={fleet.isFetching && Boolean(fleet.data)}
              onClick={() => void fleet.refetch()}
            />
          }
        />
        <PagePanel
          flush={Boolean(lanes?.length)}
          title="隔离环境"
          description="当前宿主只报告一条执行隔离通道，不是独立管理的沙箱集群。"
          extra={
            <Tooltip title={FLEET_UNAVAILABLE}>
              <span>
                <Button disabled>集群预演</Button>
              </span>
            </Tooltip>
          }
        >
          {status === 401 || status === 403 ? (
            <ContentState
              tone="warning"
              title="无权查看隔离环境"
              description="当前账号没有查看隔离环境的权限。权限调整后可重新读取。"
              actions={<Button onClick={() => void fleet.refetch()}>重试</Button>}
            />
          ) : fleet.error && !fleet.data ? (
            <ContentState
              tone="error"
              title="隔离环境加载失败"
              description="暂时无法读取宿主的隔离环境，请稍后重试。"
              actions={<Button onClick={() => void fleet.refetch()}>重试</Button>}
            />
          ) : lanes === null ? (
            <ContentState
              tone="error"
              title="无法识别宿主返回的隔离环境"
              description="宿主返回的数据格式与当前版本不一致，请确认服务端与管理台版本一致后重试。"
              actions={<Button onClick={() => void fleet.refetch()}>重试</Button>}
            />
          ) : !fleet.isLoading && lanes?.length === 0 ? (
            <ContentState
              icon={<Box size={32} aria-hidden />}
              title="未配置执行隔离通道"
              description="当前宿主没有启用隔离执行通道，因此没有可报告或诊断的隔离环境。"
            />
          ) : (
            <Table<LaneSummary>
              rowKey="id"
              loading={fleet.isLoading}
              dataSource={lanes ?? []}
              pagination={false}
              rowClassName={() => 'platform-sandboxes-row'}
              onRow={(row) => ({
                onClick: (event) => {
                  if ((event.target as HTMLElement).closest('a,button')) return;
                  select(row.id);
                }
              })}
              columns={[
                {
                  title: '隔离环境',
                  key: 'name',
                  render: (_, row) => (
                    <span className="platform-sandboxes-name">
                      <Button type="link" onClick={() => select(row.id)}>
                        {label(kindLabels, row.kind)}
                      </Button>
                      <small>{row.id}</small>
                    </span>
                  )
                },
                {
                  title: '隔离方式',
                  key: 'provider',
                  render: (_, row) => <IsolationTag provider={row.provider} />
                },
                {
                  title: '状态',
                  key: 'status',
                  render: (_, row) => <StatusTag status={row.status} />
                },
                {
                  title: '可调用能力',
                  key: 'capabilities',
                  render: (_, row) => `${row.capabilities.length} 项`
                },
                {
                  title: '操作',
                  key: 'actions',
                  render: (_, row) => (
                    <Button type="link" onClick={() => select(row.id)}>
                      查看与诊断
                    </Button>
                  )
                }
              ]}
            />
          )}
        </PagePanel>
      </div>
      {selected && <LaneDrawer key={selected} id={selected} onClose={() => select(null)} />}
    </ProPageContainer>
  );
}

function LaneDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { message } = App.useApp();
  const detailQuery = useSandboxDetail('platform', id);
  const diagnose = useSandboxDiagnose('platform');
  const [diagnosis, setDiagnosis] = useState<{ result: LaneDiagnosis; at: string } | null>(null);
  const [diagnoseError, setDiagnoseError] = useState('');
  const detail = detailQuery.data ? readLaneDetail(detailQuery.data as unknown) : undefined;
  const missing = detailQuery.error?.status === 404;

  const runDiagnosis = async () => {
    setDiagnoseError('');
    try {
      const result = readLaneDiagnosis((await diagnose.mutateAsync(id)) as unknown);
      if (!result) throw new Error('宿主返回的诊断结果无法识别。');
      setDiagnosis({ result, at: new Date().toISOString() });
      const failed = result.checks.filter((check) => check.status !== 'ok').length;
      if (failed) message.warning(`诊断完成，${failed} 项需要关注`);
      else message.success('诊断完成，全部检查通过');
    } catch (reason) {
      setDiagnoseError(reason instanceof Error ? reason.message : '诊断失败，请重试。');
    }
  };

  return (
    <Drawer open overlaySize="standard" title="隔离环境详情" onClose={onClose} destroyOnHidden>
      {detailQuery.isLoading ? (
        <ContentState busy title="正在读取隔离环境" />
      ) : missing ? (
        <ContentState
          tone="warning"
          title="隔离环境不存在"
          description="宿主当前没有这个隔离环境，可能已更换执行通道。"
          actions={<Button onClick={onClose}>返回列表</Button>}
        />
      ) : detailQuery.error || !detail ? (
        <ContentState
          tone="error"
          title="隔离环境读取失败"
          description={
            detailQuery.error
              ? '暂时无法读取隔离环境详情，请稍后重试。'
              : '宿主返回的数据无法识别。'
          }
          actions={<Button onClick={() => void detailQuery.refetch()}>重试</Button>}
        />
      ) : (
        <>
          <DetailSummary
            icon={<Box size={18} />}
            title={label(kindLabels, detail.kind)}
            meta={
              <>
                <StatusTag status={detail.status} />
                <IsolationTag provider={detail.provider} />
              </>
            }
            subtitle="宿主上执行不可信工具调用的唯一隔离通道。"
          />
          <DetailSection title="隔离与网络">
            <FieldGrid
              items={[
                {
                  key: 'provider',
                  label: '运行方式',
                  value: label(providerLabels, detail.provider)
                },
                {
                  key: 'os',
                  label: '系统级隔离',
                  value:
                    detail.osIsolation === undefined
                      ? undefined
                      : detail.osIsolation
                        ? '已验证'
                        : '未验证'
                },
                {
                  key: 'network',
                  label: '网络策略',
                  value: detail.networkPolicy && label(networkLabels, detail.networkPolicy),
                  wide: true
                },
                { key: 'id', label: '通道标识', value: detail.id, copy: true, wide: true }
              ]}
            />
          </DetailSection>
          <DetailSection
            title="诊断"
            description="检查系统级隔离、网络策略和调用后清理。诊断只读取状态，不会改变通道。"
            extra={
              <Button
                icon={<Stethoscope size={16} aria-hidden />}
                loading={diagnose.isPending}
                onClick={() => void runDiagnosis()}
              >
                {diagnosis ? '重新诊断' : '运行诊断'}
              </Button>
            }
          >
            {diagnoseError ? (
              <StatusNotice as="p" tone="error" role="alert" className="platform-sandboxes-error">
                {diagnoseError}
              </StatusNotice>
            ) : diagnosis ? (
              <>
                <ul className="platform-sandboxes-checks" aria-label="诊断结果">
                  {diagnosis.result.checks.map((check) => {
                    const copy = checkLabels[check.name];
                    const ok = check.status === 'ok';
                    return (
                      <li key={check.name}>
                        <Tag variant="filled" color={ok ? 'success' : 'warning'}>
                          {ok ? '正常' : '需关注'}
                        </Tag>
                        <div>
                          <strong>{copy?.title ?? check.name}</strong>
                          <p>{(copy && (ok ? copy.ok : copy.degraded)) || check.detail}</p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <p className="platform-sandboxes-muted">
                  诊断于 {formatFullDateTime(diagnosis.at)}
                </p>
              </>
            ) : (
              <p className="platform-sandboxes-muted">尚未运行诊断。</p>
            )}
          </DetailSection>
          <DetailSection
            title={`可调用能力 · ${detail.capabilities.length} 项`}
            description="在此通道中注册的工具。"
          >
            {detail.capabilities.length ? (
              <ul className="platform-sandboxes-capabilities">
                {detail.capabilities.map((capability) => (
                  <li key={capability}>{capability}</li>
                ))}
              </ul>
            ) : (
              <p className="platform-sandboxes-muted">没有注册可调用能力。</p>
            )}
          </DetailSection>
          <DetailSection
            title="修复"
            extra={
              <Tooltip title={FLEET_UNAVAILABLE}>
                <span>
                  <Button disabled>修复预览</Button>
                </span>
              </Tooltip>
            }
          >
            <p className="platform-sandboxes-muted">
              执行隔离通道随宿主配置生效，当前版本不提供修复预览或修复操作。
            </p>
          </DetailSection>
        </>
      )}
    </Drawer>
  );
}
