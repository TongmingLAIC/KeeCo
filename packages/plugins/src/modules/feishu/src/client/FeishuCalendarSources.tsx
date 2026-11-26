import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { PluginConnectionRow } from '@keeco/components/advanced/market/PluginConnectionRow';
import { Button } from '@keeco/components/basic';
import type { AppStoreInstallation } from '@keeco/contracts';
import { CredentialSourceAccount } from '@keeco/plugins/connections/client/CredentialReferenceField';
import {
  PluginResourceContext,
  usePluginResourceClient
} from '@keeco/shared/api/pluginResourceContext';
import type {
  PluginResourceDetail,
  PluginResourceInstallationDetail
} from '@keeco/shared/api/pluginResources';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { installationStatus } from '@keeco/shared/pluginUI/installationStatus';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays } from 'lucide-react';
import type { ComponentType } from 'react';
import { useMemo } from 'react';
import { feishuCalendarClient } from './resourceApi';

interface ResourceControls {
  Actions: ComponentType<{
    compact?: boolean;
    detail: PluginResourceDetail;
    installations: AppStoreInstallation[];
    queryScope: string[];
    onInstalled(): void;
  }>;
  Settings: ComponentType<{ installation: PluginResourceInstallationDetail; queryScope: string[] }>;
}

/** Data-source records retain their original credentials, grants and encrypted containers. */
export function FeishuCalendarSources({
  itemId,
  pluginInstallationId,
  connectionId,
  controls: { Actions, Settings }
}: {
  controls: ResourceControls;
  itemId: string;
  pluginInstallationId: string;
  connectionId: string;
}) {
  const api = useMemo(() => feishuCalendarClient(pluginInstallationId), [pluginInstallationId]);
  const { user } = useAuth();
  const queryScope = [
    'feishu-calendar-sources',
    authSubjectId(user) ?? '',
    user?.tenantId ?? '',
    pluginInstallationId,
    itemId,
    connectionId
  ];
  const sources = useQuery<{
    detail: PluginResourceDetail;
    records: PluginResourceInstallationDetail[];
  }>({
    queryKey: [...queryScope, 'list'],
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.records.some((item) =>
        ['pending', 'preparing'].includes(item.operation.phase)
      )
        ? 500
        : false,
    queryFn: async ({ signal }) => {
      const [detail, rows] = await Promise.all([
        api.detail(itemId, signal),
        api.installations(signal)
      ]);
      const existing = rows.filter(
        (row) => row.itemId === itemId && row.realizationState !== 'uninstalled'
      );
      const records = await Promise.all(
        existing.map(async (row) => {
          const record = await api.installation(row.id, signal);
          const plan = record.effective?.plan ?? record.candidate;
          const credential = plan?.graph.find((node) => node.itemId === itemId)?.settings
            .credential;
          if (!credential || typeof credential !== 'object' || !('secretRef' in credential))
            return null;
          const options = await api.credentialOptions(
            itemId,
            'credential',
            credential.secretRef,
            signal
          );
          return options.selected?.externalAuthorizationId === connectionId ? record : null;
        })
      );
      return { detail, records: records.filter((record) => record !== null) };
    }
  });
  return (
    <PluginResourceContext.Provider value={api}>
      <CredentialSourceAccount.Provider value={connectionId}>
        <section className="feishu-calendar-sources" aria-label={copy('日历来源与授权')}>
          <PluginConnectionRow
            icon={CalendarDays}
            name={copy('日历来源')}
            description={copy('选择要同步到 KeeCo 的飞书日历。')}
            status={
              sources.isError
                ? copy('无法读取日历来源')
                : !sources.data
                  ? copy('正在读取日历来源')
                  : sources.data.records.length
                    ? copy('{{count}} 个来源', { count: sources.data.records.length })
                    : copy('未连接')
            }
          >
            {sources.isError ? (
              <Button variant="outlined" onClick={() => void sources.refetch()}>
                {copy('重试')}
              </Button>
            ) : (
              sources.data && (
                <Actions
                  compact
                  detail={sources.data.detail}
                  installations={[]}
                  queryScope={queryScope}
                  onInstalled={() => void sources.refetch()}
                />
              )
            )}
          </PluginConnectionRow>
          {sources.data?.records.map((record) => (
            <SourceRow
              Settings={Settings}
              key={record.installation.id}
              record={record}
              queryScope={queryScope}
            >
              <Actions
                detail={sources.data!.detail}
                installations={[record.installation]}
                queryScope={queryScope}
                onInstalled={() => void sources.refetch()}
              />
            </SourceRow>
          ))}
        </section>
      </CredentialSourceAccount.Provider>
    </PluginResourceContext.Provider>
  );
}

function SourceRow({
  record,
  queryScope,
  children,
  Settings
}: {
  Settings: ResourceControls['Settings'];
  record: PluginResourceInstallationDetail;
  queryScope: string[];
  children: React.ReactNode;
}) {
  const api = usePluginResourceClient();
  const queryClient = useQueryClient();
  const { installation, operation } = record;
  const control = useMutation({
    mutationFn: async (action: 'enable' | 'disable' | 'retry') => {
      if (action === 'retry') return api.retry(operation.id);
      return api.control(installation.id, {
        action,
        expectedRevision: installation.controlRevision,
        idempotencyKey: `calendar:${installation.id}:${installation.controlRevision}:${action}`
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryScope })
  });
  const toggle = installation.desiredState === 'enabled' ? 'disable' : 'enable';
  return (
    <section>
      <h3>
        {copy('日历来源')} · {record.installation.id.slice(-8)}
      </h3>
      <p>{copy(installationStatus(installation))}</p>
      {['ready', 'disabled', 'failed'].includes(installation.realizationState) && (
        <Button disabled={control.isPending} onClick={() => control.mutate(toggle)}>
          {copy(toggle === 'disable' ? '停用' : '启用')}
        </Button>
      )}
      {operation.phase === 'failed' && (
        <Button disabled={control.isPending} onClick={() => control.mutate('retry')}>
          {copy('重试')}
        </Button>
      )}
      {control.error && (
        <StatusNotice as="p" tone="error" role="alert">
          {control.error.message}
        </StatusNotice>
      )}
      <Settings installation={record} queryScope={queryScope} />
      {children}
    </section>
  );
}
