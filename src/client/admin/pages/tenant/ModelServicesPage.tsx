import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, ContentState, LoadFailure, Switch } from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import type { ModelServiceRegistration } from '@keeco/contracts/omniroute/model-service-setup';
import { apiGet } from '@keeco/shared/api/client';
import { llmProviderLogoRecords } from '@keeco/shared/brandLogos';
import { useUpdateGatewaySecurityPolicy } from '@keeco/shared/hooks';
import { useModelServices } from '@keeco/shared/hooks/modelServices';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { modelServiceLogo, modelServiceText } from '@keeco/shared/modelServicePresentation';

function hosts({ service }: ModelServiceRegistration) {
  return [...new Set(service.endpoints.map(({ baseUrl }) => new URL(baseUrl).host))].join(' · ');
}

/** Built-in and installed Model services share one switch: the organization's disabled list. */
export default function ModelServicesPage() {
  const { modal, message } = App.useApp();
  const qc = useQueryClient();
  const services = useModelServices();
  const connections = useQuery({
    queryKey: queryKeys.selfMaas.modelServiceConnections,
    queryFn: async () =>
      (
        await apiGet<{ data: { connections: Record<string, number> } }>(
          '/api/v1/model-services/connections'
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
    const count = connections.data?.[id] ?? 0;
    modal.confirm({
      title: `停用${title}`,
      content:
        (count
          ? `组织内 ${count} 个连接将无法使用。`
          : connections.isError
            ? '读取连接数失败，已保存的连接可能受影响。'
            : '组织内没有使用此服务的连接。') + '停用后，成员也不能把它的地址保存为自定义连接。',
      okText: '停用',
      okButtonProps: { danger: true },
      onOk: () => save(new Set(disabled).add(id), `已停用${title}`)
    });
  };
  const section = (title: string, rows: readonly ModelServiceRegistration[]) =>
    rows.length > 0 && (
      <CapabilityList title={title} layout="list">
        {rows.map((registration) => {
          const { service } = registration;
          const count = connections.data?.[service.id];
          const on = !disabled.has(service.id);
          const name = modelServiceText(service.title, service.titles);
          return (
            <CapabilityListItem
              key={service.id}
              name={name}
              identifier={service.id}
              icon={
                <BrandLogoAvatar
                  label={name}
                  logo={
                    modelServiceLogo(service.name, service.presentation) ??
                    llmProviderLogoRecords[service.name]
                  }
                />
              }
              description={hosts(registration)}
              meta={[
                `版本 ${service.version}`,
                ...(count === undefined ? [] : [`${count} 个连接`])
              ].join(' · ')}
              actions={
                <Switch
                  aria-label={`${on ? '停用' : '启用'}${name}`}
                  checked={on}
                  loading={update.isPending}
                  onChange={(next) => toggle(registration, next)}
                />
              }
            />
          );
        })}
      </CapabilityList>
    );
  return (
    <ProPageContainer surface="admin">
      <PageHeader title="模型服务" />
      {services.isPending && <ContentState busy title="读取中" />}
      {services.isError && <LoadFailure title="模型服务读取失败" onRetry={services.refetch} />}
      {data && (
        <>
          <Alert
            showIcon
            type="info"
            title="停用的服务不出现在成员的模型服务目录中，其地址上的连接都不能使用。模型服务插件的安装和卸载在插件管理中进行。"
          />
          {section('内置服务', data.builtin)}
          {section('已安装的插件', data.installed)}
        </>
      )}
    </ProPageContainer>
  );
}
