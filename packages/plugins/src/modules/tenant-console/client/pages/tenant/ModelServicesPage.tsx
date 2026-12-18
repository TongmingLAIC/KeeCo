import { useContext, useState } from 'react';
import { modelResourceConfirmation } from './modelResourceConfirmation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Grid2X2, Info } from 'lucide-react';
import {
  App,
  Modal,
  Tooltip,
  ContentState,
  LoadFailure,
  Switch,
  Tag
} from '@keeco/components/basic';
import { DataTable, ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';

import type { ModelServiceRegistration } from '@keeco/contracts/omniroute/model-service-setup';
import { apiGet } from '@keeco/shared/api/client';

import { useCan } from '@keeco/shared/auth';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useUpdateGatewaySecurityPolicy } from '@keeco/shared/hooks';
import { useModelServices } from '@keeco/shared/hooks/modelServices';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { modelServiceText } from '@keeco/shared/modelServicePresentation';

import './TenantListToolbar.css';
import './ModelSettingsTable.css';
import './ModelServicesPage.css';

function hosts({ service }: ModelServiceRegistration) {
  return [...new Set(service.endpoints.map(({ baseUrl }) => new URL(baseUrl).host))].join(' · ');
}

/** Built-in and installed Model services share one switch: the organization's disabled list. */
export default function ModelServicesPage() {
  const { message } = App.useApp();
  const [disableId, setDisableId] = useState<string>();
  const qc = useQueryClient();
  const services = useModelServices();
  const compact = useMobileForm();
  const scope = useContext(ManagementScopeContext);
  const enterpriseId = scope?.kind === 'organization' ? scope.tenantId : undefined;
  // Policy edits require api.manage, but the organization-wide connection count requires model.manage.
  const canReadConnections = useCan('model.manage');
  const connections = useQuery({
    enabled: canReadConnections,
    queryKey: [...queryKeys.selfMaas.modelServiceConnections, scope?.tenantId],
    queryFn: async () =>
      (
        await apiGet<{ data: { connections: Record<string, number> } }>(
          '/api/v1/model-services/connections',
          { query: { enterpriseId } }
        )
      ).data.connections
  });
  const update = useUpdateGatewaySecurityPolicy({
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.selfMaas.modelServices });
      void qc.invalidateQueries({ queryKey: queryKeys.selfMaas.modelServiceConnections });
    }
  });
  const data = services.data;
  const disabled = new Set(data?.disabled ?? []);
  const save = async (next: Set<string>, done: string) => {
    try {
      await update.mutateAsync({ disabledModelServices: [...next].sort() });
      message.success(done);
      setDisableId(undefined);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存失败，请重试');
    }
  };
  const toggle = (registration: ModelServiceRegistration, enabled: boolean) => {
    const { id } = registration.service;
    const title = modelServiceText(registration.service.title, registration.service.titles);
    if (enabled) {
      const next = new Set(disabled);
      next.delete(id);
      void save(next, `已启用${title}`);
      return;
    }
    setDisableId(id);
  };
  const selected =
    data && disableId && !disabled.has(disableId)
      ? [...data.builtin, ...data.installed].find(({ service }) => service.id === disableId)
          ?.service
      : undefined;
  const selectedName = selected && modelServiceText(selected.title, selected.titles);
  const counts = canReadConnections && connections.isSuccess ? connections.data : undefined;
  const count = selected && counts?.[selected.id];
  const waitingForConnections = canReadConnections && connections.isPending;
  const section = (title: string, description: string, rows: readonly ModelServiceRegistration[]) =>
    rows.length > 0 && (
      <PagePanel
        className="model-settings-table"
        title={title}
        extra={
          <Tooltip title={description}>
            <span aria-label={description} tabIndex={0}>
              <Info size={16} />
            </span>
          </Tooltip>
        }
        flush
      >
        <DataTable<ModelServiceRegistration>
          rowKey={({ service }) => service.id}
          dataSource={rows}
          zebra={false}
          pagination={false}
          columns={[
            {
              title: '服务',
              key: 'service',
              render: (_, registration) => {
                const { service } = registration;
                const name = modelServiceText(service.title, service.titles);

                const count = counts ? (counts[service.id] ?? 0) : undefined;
                return (
                  <div className="tenant-service-identity">
                    <Grid2X2 size={18} aria-hidden />
                    <div>
                      <Tooltip
                        title={[
                          hosts(registration),
                          service.id,
                          count === undefined ? '' : count + ' 个连接'
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        <strong tabIndex={0}>{name}</strong>
                      </Tooltip>
                      {compact && (
                        <>
                          <small>{hosts(registration)}</small>
                          <small>
                            {[
                              service.id,
                              `版本 ${service.version}`,
                              count === undefined ? '' : `${count} 个连接`
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </small>
                        </>
                      )}
                    </div>
                  </div>
                );
              }
            },
            {
              title: '版本',
              key: 'version',
              width: '23.4%',
              hidden: compact,
              render: (_, { service }) => service.version
            },
            {
              title: '状态',
              key: 'status',
              width: compact ? 68 : '22%',
              render: (_, { service }) => {
                const off = disabled.has(service.id);
                const tone = off ? 'default' : 'success';
                return (
                  <Tag variant="filled" className="tenant-list-badge" color={tone} data-tone={tone}>
                    {off ? '停用' : '启用'}
                  </Tag>
                );
              }
            },
            {
              title: <span>操作</span>,
              align: compact ? 'right' : 'left',
              key: 'controls',
              width: compact ? 80 : '22.4%',
              render: (_, registration) => {
                const { service } = registration;
                const on = !disabled.has(service.id);
                const name = modelServiceText(service.title, service.titles);
                return (
                  <Switch
                    aria-label={`${on ? '停用' : '启用'}${name}`}
                    checked={on}
                    disabled={on && waitingForConnections}
                    loading={update.isPending}
                    onChange={(next) => toggle(registration, next)}
                  />
                );
              }
            }
          ]}
        />
        <div className="enterprise-record-count">当前显示 {rows.length} 条记录</div>
      </PagePanel>
    );
  return (
    <ProPageContainer surface="admin">
      <div className="governance-page tenant-model-services">
        <PageHeader title="模型服务" />
        {selected && (
          <Modal
            {...modelResourceConfirmation}
            open
            title="停用模型服务"
            okText="确认停用"
            cancelText="取消"
            okButtonProps={{ danger: true, disabled: update.isPending || waitingForConnections }}
            confirmLoading={update.isPending}
            onCancel={() => {
              if (!update.isPending) setDisableId(undefined);
            }}
            onOk={() => save(new Set(disabled).add(selected.id), `已停用${selectedName}`)}
          >
            <p className="model-resource-warning">
              {!canReadConnections
                ? '已保存的连接可能受影响。'
                : connections.isError
                  ? '读取连接数失败，已保存的连接可能受影响。'
                  : count
                    ? `企业内 ${count} 个连接将无法使用。`
                    : '企业内暂无使用此服务的连接。'}
              停用后，成员目录将隐藏此服务，其地址也不能用于自定义连接。
            </p>
            <FieldGrid
              columns={1}
              items={[
                { label: '服务', value: selectedName },
                { label: '版本', value: selected.version }
              ]}
            />
          </Modal>
        )}
        {services.isPending && <ContentState busy title="读取中" />}
        {services.isError && <LoadFailure title="模型服务读取失败" onRetry={services.refetch} />}
        {data && (
          <>
            {canReadConnections && connections.isError && (
              <LoadFailure title="连接数读取失败" onRetry={connections.refetch} />
            )}
            {section(
              '内置服务',
              '停用后，成员将无法在目录中找到该服务，已保存的连接也将无法使用。',
              data.builtin
            )}
            {section(
              '已安装的插件',
              '这些服务由已安装的插件提供。停用后，成员将无法使用对应的连接。',
              data.installed
            )}
            {!data.builtin.length && !data.installed.length && (
              <ContentState
                title="暂无模型服务"
                description="当前企业没有可用的内置服务或模型服务插件，请联系部署管理员确认。"
              />
            )}
          </>
        )}
      </div>
    </ProPageContainer>
  );
}
