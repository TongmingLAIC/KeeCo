import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SettingsRow, SettingsSection } from '@keeco/components/advanced/PageSkeletons';
import {
  externalAgentDirectoryProviderSchema,
  type ExternalAgentAvailability
} from '@keeco/contracts';
import { useId, useState, type ReactNode } from 'react';
import { Button, ContentState, Switch } from '@keeco/components/basic';
import { Settings, MessageCircle } from 'lucide-react';
import { useSelfModels } from '@keeco/shared/hooks';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { externalAgentIcon } from '@keeco/shared/assets/logos/coding-agents';
import {
  PluginDetailLayout,
  type PluginDetailSection
} from '@keeco/components/advanced/market/PluginDetailLayout';
import { externalAgentProvider } from './externalAgentProvider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ExternalAgentModelSource } from '../../permissions/ExternalAgentModelSource';
import { ExternalAgentAccessDialog } from '../../permissions/ExternalAgentAccessDialog';
import { sessionProjects } from '../../plugins/sessionProjects';

export function ExternalAgentDetail(props: Omit<Parameters<typeof Details>[0], 'provider'>) {
  return externalAgentProvider ? <Details {...props} provider={externalAgentProvider} /> : null;
}
function Details({
  provider: { externalAgentDisplay, externalAgentStatusLabel },
  agent,
  management,
  hostControl,
  checking,
  error,
  onBack,
  onManage,
  onDetails,
  onStart,
  onHistory,
  onRefresh,
  directoryProject,
  directorySession
}: {
  provider: NonNullable<typeof externalAgentProvider>;
  agent: ExternalAgentAvailability;
  management: boolean;
  hostControl?: ReactNode;
  checking: boolean;
  error?: string;
  onBack(): void;
  onManage(): void;
  onDetails(): void;
  onStart(): void;
  onHistory(): void;
  onRefresh(): void;
  directoryProject?: string | undefined;
  directorySession?: string | undefined;
}) {
  const enableId = useId();
  const directoryProvider = externalAgentDirectoryProviderSchema.safeParse(agent.provider).data;
  const [directory, setDirectory] = useState<{ projectId?: string; sessionId?: string }>();
  const modelProvider =
    agent.provider === 'deepseek-harness' ||
    agent.provider === 'openclaw' ||
    agent.provider === 'hermes-agent'
      ? agent.provider
      : undefined;
  const models = useSelfModels({ enabled: management && !!modelProvider });
  const { user } = useAuth();
  const client = useQueryClient();
  const endpoint = `/api/v1/external-agents/${agent.provider}/enabled`;
  const key = ['external-agent-enabled', authSubjectId(user), agent.provider];
  const canEnable =
    agent.installed && !['unsupported', 'disabled', 'not-installed'].includes(agent.state);
  const setting = useQuery({
    queryKey: key,
    enabled: canEnable,
    queryFn: ({ signal }) => apiGet<{ enabled: boolean; revision: number }>(endpoint, { signal })
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      apiCommand(endpoint, { enabled, revision: setting.data!.revision }),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: key });
      window.dispatchEvent(new Event('keeco:external-agents-changed'));
      onRefresh();
    }
  });
  const sections: PluginDetailSection[] = [];
  if (management)
    sections.push({
      key: 'settings',
      children: (
        <>
          {agent.message && (
            <StatusNotice as="p" tone="info" role="status">
              {agent.message}
            </StatusNotice>
          )}
          {hostControl && <SettingsRow label={copy('宿主插件')}>{hostControl}</SettingsRow>}
          {modelProvider && (
            <SettingsSection title={copy('模型设置')}>
              <ExternalAgentModelSource
                provider={modelProvider}
                models={models.data ?? []}
                disabled={checking}
              />
            </SettingsSection>
          )}
          {sessionProjects && directoryProvider && agent.installed && (
            <SettingsSection title={copy('项目目录授权')}>
              <SettingsRow label={copy('项目文件夹')}>
                <sessionProjects.Picker
                  projectId={directoryProject ?? null}
                  allowCreate={false}
                  onSelect={(project) => {
                    if (project) setDirectory({ projectId: project.id });
                  }}
                />
                {directoryProject && (
                  <Button onClick={() => setDirectory({ projectId: directoryProject })}>
                    {copy('管理目录授权')}
                  </Button>
                )}
              </SettingsRow>
              {directorySession && (
                <SettingsRow label={copy('原会话目录')}>
                  <Button onClick={() => setDirectory({ sessionId: directorySession })}>
                    {copy('管理目录授权')}
                  </Button>
                </SettingsRow>
              )}
              {directory && (
                <ExternalAgentAccessDialog
                  key={directory.projectId ?? directory.sessionId}
                  provider={directoryProvider}
                  name={externalAgentDisplay(agent).name}
                  project={directory}
                  onClose={() => setDirectory(undefined)}
                />
              )}
            </SettingsSection>
          )}
          {(setting.isError || toggle.isError) && (
            <SettingsSection>
              <LoadFailure title={copy('智能体设置更新失败')} onRetry={setting.refetch} />
            </SettingsSection>
          )}
        </>
      )
    });
  else if (agent.installed && agent.state !== 'disabled')
    sections.push({
      key: 'history',
      children: (
        <Button variant="outlined" onClick={onHistory}>
          {copy('查看项目与会话')}
        </Button>
      )
    });
  return (
    <article className={management ? 'plugin-settings-record' : 'plugin-record'}>
      <PluginDetailLayout
        resourceKind="agent"
        onBack={onBack}
        backLabel={copy(management ? '智能体设置' : '返回智能体目录')}
        backInlineLabel={copy(management ? '智能体设置' : '智能体')}
        name={externalAgentDisplay(agent).name}
        publisher={copy('本机外部智能体')}
        description={externalAgentDisplay(agent).description}
        icon={<img src={externalAgentIcon(agent)} alt="" />}
        actions={
          <>
            {canEnable && (
              <Switch
                id={enableId}
                aria-label={copy('启用智能体')}
                checked={setting.data?.enabled === true}
                loading={toggle.isPending || setting.isPending}
                disabled={!setting.data || setting.isError}
                onChange={(enabled) => toggle.mutate(enabled)}
              />
            )}
            {management ? (
              <>
                <Button variant="outlined" onClick={onDetails}>
                  {copy('查看详情')}
                </Button>
                <Button variant="outlined" loading={checking} onClick={onRefresh}>
                  {copy('检查连接')}
                </Button>
              </>
            ) : (
              <Button variant="outlined" icon={<Settings size={16} />} onClick={onManage}>
                {copy('管理')}
              </Button>
            )}
          </>
        }
        primaryAction={
          !management &&
          agent.available &&
          !checking &&
          !error && (
            <Button
              presentation="catalog-primary"
              type="primary"
              icon={<MessageCircle size={16} />}
              onClick={onStart}
            >
              {copy('立即试用')}
            </Button>
          )
        }
        sections={sections}
        factsHeading={copy('关于')}
        references={agent.references}
        facts={[
          { label: copy('运行位置'), value: copy('本机') },
          ...(agent.connectionProtocol
            ? [{ label: copy('接入协议'), value: agent.connectionProtocol }]
            : []),
          { label: copy('安装状态'), value: copy(agent.installed ? '已安装' : '未安装') },
          {
            label: copy('连接状态'),
            value: copy(
              error ? '待确认' : checking ? '正在检查连接…' : externalAgentStatusLabel(agent)
            )
          },
          ...(/^https:\/\//i.test(agent.installationUrl)
            ? [
                {
                  label: copy('使用文档'),
                  value: (
                    <a href={agent.installationUrl} target="_blank" rel="noopener noreferrer">
                      {copy('安装指南')}
                    </a>
                  )
                }
              ]
            : [])
        ]}
      >
        {error && (
          <ContentState
            tone="error"
            title={copy(error)}
            actions={
              <Button variant="outlined" onClick={onRefresh}>
                {copy('重试')}
              </Button>
            }
          />
        )}
      </PluginDetailLayout>
    </article>
  );
}

/** List cards use the same enable endpoint as the detail header. */
export function ExternalAgentListSwitch({
  agent,
  onChanged
}: {
  agent: ExternalAgentAvailability;
  onChanged(): void;
}) {
  const { user } = useAuth();
  const client = useQueryClient();
  const endpoint = `/api/v1/external-agents/${agent.provider}/enabled`;
  const key = ['external-agent-enabled', authSubjectId(user), agent.provider];
  const setting = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiGet<{ enabled: boolean; revision: number }>(endpoint, { signal })
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      apiCommand(endpoint, { enabled, revision: setting.data!.revision }),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: key });
      window.dispatchEvent(new Event('keeco:external-agents-changed'));
      onChanged();
    }
  });
  return (
    <Switch
      aria-label={copy('启用 {{v0}}', { v0: agent.name })}
      checked={setting.data?.enabled === true}
      loading={toggle.isPending || setting.isPending}
      disabled={!setting.data || setting.isError}
      onChange={(enabled) => toggle.mutate(enabled)}
    />
  );
}
