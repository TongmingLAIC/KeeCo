import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { runFailureLabel } from '@keeco/shared/runFailure';
import { AgentConversationLayout, AgentInputComposer } from '@keeco/components/advanced';
import type { ResolvedExperienceSurface } from '@keeco/shared/sandbox/experience';
import {
  createClientCorrelationToken,
  type ExecutionPluginCatalogView,
  type PlatformJsonValue
} from '@keeco/shared/api';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { DocumentPreviewLink } from '@keeco/components/basic/DocumentPreviewLink';
import { Alert, Select as AntSelect, Button, Flex, Tag, Typography } from '@keeco/components/basic';
import { Unplug } from 'lucide-react';
import { useState } from 'react';
import { resolveArtifactWorkspace } from './artifactWorkspaceRoute';
import './PlatformAgentRuntime.css';
import { WorkspaceSurfaceBody } from './WorkspaceSurfaceBody';

const { Paragraph, Text, Title } = Typography;

interface PlatformAgentRuntimeProps {
  title: string;
  runtimeRevisionId: string;
  runtimeRevisionDigest: string;
  runtimeSessionId: string;
  triggerId: string;
  triggerKind: 'conversation' | 'http' | 'manual';
  surface: ResolvedExperienceSurface;
}

const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'dead_letter']);

type PlatformAgentRuntimeViewProps = PlatformAgentRuntimeProps;
export const PlatformAgentRuntime = optionalSurface<ExecutionHooks, PlatformAgentRuntimeViewProps>(
  SessionExecutions,
  PlatformAgentRuntimeView
);

function PlatformAgentRuntimeView({
  provided: SessionExecutions,
  title,
  runtimeRevisionId,
  runtimeSessionId,
  triggerId,
  triggerKind,
  surface
}: PlatformAgentRuntimeViewProps & { provided: ExecutionHooks }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [question, setQuestion] = useState('');
  const [executionId, setExecutionId] = useState<string>();
  const [pluginActionMessage, setPluginActionMessage] = useState('');
  const trigger = SessionExecutions.useTriggerAgentExecution();
  const cancel = SessionExecutions.useCancelAgentExecution();
  const execution = SessionExecutions.useAgentExecution(executionId, {
    enabled: Boolean(executionId)
  });
  const plugins = SessionExecutions.useAgentExecutionPlugins(executionId, {
    enabled: Boolean(executionId)
  });
  const revisePlugins = SessionExecutions.useReviseAgentExecutionPlugins();
  const current = execution.data ?? trigger.data;
  const status = current?.status;
  const running = Boolean(status && !terminalStatuses.has(status));
  const canRevisePlugins = status === 'queued' || status === 'waiting';
  const terminalFailure = status === 'failed' || status === 'dead_letter';
  const cancelled = status === 'cancelled';
  const result = SessionExecutions.useAgentExecutionResult(executionId, {
    enabled: status === 'succeeded'
  });
  const artifactWorkspace = result.data
    ? resolveArtifactWorkspace(result.data.payload, surface)
    : null;

  async function run() {
    const prompt = question.trim();
    if (!prompt || trigger.isPending) return;
    const nonce = createClientCorrelationToken();
    const admitted = await trigger.mutateAsync({
      runtimeSessionId,
      triggerId,
      kind: triggerKind,
      requestKey: `app:${runtimeRevisionId}:${nonce}`,
      payload: { question: prompt }
    });
    setExecutionId(admitted.id);
  }

  async function cancelExecution() {
    if (!current || terminalStatuses.has(current.status) || cancel.isPending) return;
    await cancel.mutateAsync({
      executionId: current.id,
      expectedVersion: current.version
    });
  }

  async function reviseRuntimePlugins(
    attachPluginIds: string[],
    detachPluginIds: string[],
    successMessage: string
  ) {
    const catalog = plugins.data;
    if (!current || !catalog || !canRevisePlugins || revisePlugins.isPending) return;
    setPluginActionMessage('');
    await revisePlugins.mutateAsync({
      executionId: current.id,
      expectedRevision: catalog.revision,
      revisionToken: catalog.revisionToken,
      attachPluginIds,
      detachPluginIds
    });
    setPluginActionMessage(successMessage);
  }

  async function attachPlugin(pluginId: string, pluginName: string) {
    await reviseRuntimePlugins([pluginId], [], `已为当前任务启用“${pluginName}”`);
  }

  async function detachPlugin(pluginId: string, pluginName: string) {
    await reviseRuntimePlugins([], [pluginId], `已为当前任务停用“${pluginName}”`);
  }

  async function replacePlugin(
    currentPluginId: string,
    nextPluginId: string,
    nextPluginName: string
  ) {
    await reviseRuntimePlugins([nextPluginId], [currentPluginId], `已换成“${nextPluginName}”`);
  }

  return (
    <AgentConversationLayout
      label={title}
      composer={
        <AgentInputComposer
          value={question}
          onValueChange={setQuestion}
          onSubmit={run}
          inputAriaLabel="智能体输入"
          placeholder={interfaceCopy('输入要交给智能体处理的问题')}
          submitLabel="运行智能体"
          submitPending={trigger.isPending}
          submitDisabled={!question.trim() || running}
          features={{
            suggestions: false,
            extensions: false,
            runtimeModes: false,
            files: false,
            agents: false,
            quickCommands: false,
            permission: false,
            model: false,
            pluginActions: false
          }}
        />
      }
    >
      <Flex vertical gap={16} className="platform-agent-runtime">
        <section className="platform-agent-runtime__input" aria-label={title}>
          <Flex vertical gap={16}>
            <div>
              <Flex align="center" gap={8} wrap="wrap">
                <Title level={4} style={{ margin: 0 }}>
                  {title}
                </Title>
              </Flex>
            </div>

            <Flex justify="space-between" align="center" gap={12} wrap="wrap">
              <Text type="secondary">{interfaceCopy('插件仅用于本次运行')}</Text>
              <Flex gap={8}>
                {running && current ? (
                  <ConfirmActionButton
                    type="text"
                    loading={cancel.isPending}
                    onConfirm={() => cancelExecution()}
                  >
                    {interfaceCopy('取消执行')}
                  </ConfirmActionButton>
                ) : null}
              </Flex>
            </Flex>
          </Flex>
        </section>

        {trigger.error ? (
          <Alert
            type="error"
            showIcon
            title={interfaceCopy('执行提交失败')}
            description={trigger.error.message}
          />
        ) : null}

        {cancel.error ? (
          <Alert
            type="error"
            showIcon
            title={interfaceCopy('取消执行失败')}
            description={cancel.error.message}
          />
        ) : null}

        {current ? (
          <StatusNotice
            as="div"
            tone="error"
            className="platform-agent-runtime__status"
            role="status"
            data-tone={terminalFailure ? 'error' : status === 'succeeded' ? 'success' : 'default'}
          >
            <strong>
              {status === 'succeeded'
                ? interfaceCopy('执行成功')
                : status === 'dead_letter'
                  ? interfaceCopy('执行未完成')
                  : status === 'failed'
                    ? interfaceCopy('执行失败')
                    : status === 'waiting'
                      ? interfaceCopy('正在等待关联工作完成')
                      : status === 'cancelling'
                        ? interfaceCopy('正在停止执行')
                        : cancelled
                          ? interfaceCopy('执行已取消')
                          : status === 'queued'
                            ? interfaceCopy('正在排队')
                            : interfaceCopy('执行中')}
            </strong>
            {terminalFailure ? (
              <Text type="secondary">
                {(current.failureCode && runFailureLabel(current.failureCode)) ||
                  interfaceCopy('本次执行失败，请稍后重试。')}
              </Text>
            ) : null}
          </StatusNotice>
        ) : null}

        {result.error ? (
          <Alert
            type="warning"
            showIcon
            title={interfaceCopy('结果读取失败')}
            description={result.error.message}
          />
        ) : null}

        {status === 'succeeded' && result.data && artifactWorkspace?.ok ? (
          <WorkspaceSurfaceBody
            surface={surface}
            unifiedState="running"
            stableUrl={artifactWorkspace.stableUrl}
            embeddedUrl={artifactWorkspace.embeddedUrl}
            desiredRunning
            onActivity={() => execution.refetch()}
            onRetry={() => void result.refetch()}
          />
        ) : null}

        {status === 'succeeded' && result.data && artifactWorkspace && !artifactWorkspace.ok ? (
          <Alert
            type="error"
            showIcon
            title={interfaceCopy('沙箱展示面不可用')}
            description={artifactWorkspace.message}
          />
        ) : null}

        {status === 'succeeded' && result.data && artifactWorkspace === null ? (
          <section
            className="platform-agent-runtime__result"
            aria-label={interfaceCopy('执行结果')}
          >
            <h2>{interfaceCopy('执行结果')}</h2>
            <Flex vertical gap={12}>
              <pre className="platform-agent-runtime__output">
                {readablePayload(result.data.payload)}
              </pre>
              {result.data.reports?.length ? (
                <ul
                  className="platform-agent-runtime__reports"
                  aria-label={interfaceCopy('已保存的报告')}
                >
                  {result.data.reports.map((report) => (
                    <li key={report.artifactId}>
                      <DocumentPreviewLink href={report.previewUrl} title={report.title} />
                      <a href={report.downloadUrl}>{interfaceCopy('下载报告')}</a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </Flex>
          </section>
        ) : null}

        {plugins.data && (running || plugins.data.items.length > 0) ? (
          <section
            className="platform-agent-runtime__plugins"
            aria-label={interfaceCopy('本次运行的插件')}
          >
            <h2>{interfaceCopy('本次运行的插件')}</h2>
            {running ? (
              <Paragraph type="secondary" className="platform-agent-runtime__plugin-guide">
                {interfaceCopy('排队或等待时可以添加、移除或替换插件。')}
              </Paragraph>
            ) : null}
            {pluginActionMessage ? (
              <Alert
                className="platform-agent-runtime__plugin-success"
                type="success"
                showIcon
                title={pluginActionMessage}
              />
            ) : null}
            {plugins.data.items.length > 0 ? (
              <Flex vertical gap={12}>
                {plugins.data.items.map((plugin) => {
                  const replacements = replacementCandidates(plugin, plugins.data.availableItems);
                  return (
                    <div key={plugin.id} className="platform-agent-runtime__plugin">
                      <Flex align="center" justify="space-between" gap={12} wrap="wrap">
                        <div>
                          <Flex align="center" gap={7} wrap="wrap">
                            <Text strong>{plugin.name}</Text>
                            <Tag>{runtimePluginClassification(plugin)}</Tag>
                            <Tag color={plugin.removable ? 'purple' : 'default'}>
                              {plugin.removable ? interfaceCopy('本次添加') : interfaceCopy('内置')}
                            </Tag>
                          </Flex>
                          <Paragraph
                            type="secondary"
                            className="platform-agent-runtime__plugin-summary"
                          >
                            {plugin.summary}
                          </Paragraph>
                        </div>
                        <Flex align="center" gap={8} wrap="wrap">
                          <Tag>{plugin.providerName}</Tag>
                          <Tag color={plugin.availability === 'ready' ? 'green' : 'orange'}>
                            {plugin.configurationStatus === 'unconfigured'
                              ? interfaceCopy('未配置')
                              : plugin.availability === 'ready'
                                ? interfaceCopy('可用')
                                : interfaceCopy('暂不可用')}
                          </Tag>
                          {canRevisePlugins && plugin.removable ? (
                            <>
                              <AntSelect
                                className="platform-agent-runtime__replace"
                                aria-label={interfaceCopy('替换{{v0}}', { v0: plugin.name })}
                                value=""
                                disabled={revisePlugins.isPending || replacements.length === 0}
                                onChange={(selectedValue) => {
                                  const nextId = selectedValue;
                                  const next = replacements.find(
                                    (candidate) => candidate.id === nextId
                                  );
                                  if (next) void replacePlugin(plugin.id, next.id, next.name);
                                }}
                                options={[
                                  {
                                    value: '',
                                    disabled: true,
                                    label: (
                                      <>
                                        {replacements.length
                                          ? interfaceCopy('替换为…')
                                          : interfaceCopy('暂无同类替换')}
                                      </>
                                    )
                                  },
                                  ...replacements.map((candidate) => ({
                                    value: String(candidate.id),
                                    label: <>{candidate.name}</>
                                  }))
                                ]}
                              />
                              <Button
                                size="small"
                                type="text"
                                icon={<Unplug size={14} />}
                                aria-label={interfaceCopy('拔下{{v0}}', { v0: plugin.name })}
                                disabled={revisePlugins.isPending}
                                onClick={() => void detachPlugin(plugin.id, plugin.name)}
                              >
                                {interfaceCopy('拔下')}
                              </Button>
                            </>
                          ) : null}
                        </Flex>
                      </Flex>
                      <Flex gap={6} wrap="wrap">
                        {plugin.abilities.map((ability) => (
                          <Tag key={`${plugin.id}:${ability.kind}:${ability.id}`} color="blue">
                            {ability.succeededTitle || ability.pendingTitle || ability.id}
                          </Tag>
                        ))}
                      </Flex>
                      {plugin.statusDetail ? (
                        <Text type="secondary">{plugin.statusDetail}</Text>
                      ) : null}
                    </div>
                  );
                })}
              </Flex>
            ) : (
              <Text type="secondary">{interfaceCopy('当前任务还没有可显示的插件。')}</Text>
            )}
            {running && plugins.data.availableItems.length > 0 ? (
              <Flex vertical gap={10} className="platform-agent-runtime__available">
                <Text strong>{interfaceCopy('待接入插件')}</Text>
                <Text type="secondary">{interfaceCopy('仅列出本次运行有权使用的插件。')}</Text>
                {plugins.data.availableItems.map((plugin) => (
                  <Flex
                    key={`available:${plugin.id}`}
                    align="center"
                    justify="space-between"
                    gap={12}
                    wrap="wrap"
                    className="platform-agent-runtime__available-item"
                  >
                    <div>
                      <Text>{plugin.name}</Text>
                      <Tag>{runtimePluginClassification(plugin)}</Tag>
                      <Text type="secondary"> · {plugin.providerName}</Text>
                      {plugin.statusDetail ? (
                        <div>
                          <Text type="secondary">{plugin.statusDetail}</Text>
                        </div>
                      ) : null}
                    </div>
                    <Button
                      size="small"
                      type="text"
                      disabled={!plugin.selectable || !canRevisePlugins || revisePlugins.isPending}
                      onClick={() => void attachPlugin(plugin.id, plugin.name)}
                    >
                      {!plugin.selectable
                        ? plugin.configurationStatus === 'unconfigured'
                          ? interfaceCopy('未配置 · 不可用')
                          : interfaceCopy('暂不可用')
                        : canRevisePlugins
                          ? interfaceCopy('用于当前任务')
                          : interfaceCopy('当前状态不可接入')}
                    </Button>
                  </Flex>
                ))}
              </Flex>
            ) : null}
          </section>
        ) : null}

        {revisePlugins.error ? (
          <Alert
            type="warning"
            showIcon
            title={interfaceCopy('插件列表未更新')}
            description={interfaceCopy(
              '运行状态或插件清单刚刚发生变化，列表正在自动刷新，请稍后重试。'
            )}
          />
        ) : null}

        {plugins.error ? (
          <Alert
            type="warning"
            showIcon
            title={interfaceCopy('插件目录暂不可用')}
            description={interfaceCopy('执行不受影响，稍后会自动重新读取。')}
          />
        ) : null}
      </Flex>
    </AgentConversationLayout>
  );
}

type ExecutionPluginItem = ExecutionPluginCatalogView['items'][number];

function replacementCandidates(
  current: ExecutionPluginItem,
  available: ExecutionPluginCatalogView['availableItems']
) {
  return available.filter(
    (candidate) =>
      candidate.availability === 'ready' &&
      candidate.selectable &&
      candidate.contract === current.contract
  );
}

function runtimePluginClassification(plugin: ExecutionPluginItem) {
  const labels: Record<string, string> = {
    tool: '工具',
    skill: '技能',
    model: '模型',
    memory: '记忆',
    runtime: '运行扩展'
  };
  return labels[plugin.category.trim().toLowerCase()] ?? '插件';
}

function readablePayload(payload: PlatformJsonValue): string {
  if (typeof payload === 'string') return payload;
  if (payload && !Array.isArray(payload) && typeof payload === 'object') {
    for (const key of ['answer', 'output', 'content', 'text']) {
      const value = payload[key];
      if (typeof value === 'string') return value;
    }
  }
  return JSON.stringify(payload, null, 2);
}
