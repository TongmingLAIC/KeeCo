import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { runFailureLabel } from '@keeco/shared/runFailure';
import { Button, Flex } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ResolvedExperienceSurface } from '@keeco/shared/sandbox/experience';
import { createClientCorrelationToken, type AgentExecutionView } from '@keeco/shared/api';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { WorkspaceSurfaceBody } from './WorkspaceSurfaceBody';
import { resolveArtifactWorkspace } from './artifactWorkspaceRoute';
import StartingView from './states/StartingView';

interface ArtifactWorkspaceRuntimeProps {
  runtimeSessionId: string;
  triggerId: string;
  triggerKind: 'conversation' | 'http' | 'manual';
  surface: ResolvedExperienceSurface;
}

const failedStatuses = new Set(['failed', 'cancelled', 'dead_letter']);

/**
 * Opens a declared Artifact workspace without exposing the platform-native
 * prompt form. AgentExecution remains the authority that resolves the live
 * Sandbox and ServiceRoute; the browser never invents a container target.
 */
type ArtifactWorkspaceRuntimeViewProps = ArtifactWorkspaceRuntimeProps;
export const ArtifactWorkspaceRuntime = optionalSurface<
  ExecutionHooks,
  ArtifactWorkspaceRuntimeViewProps
>(SessionExecutions, ArtifactWorkspaceRuntimeView);

function ArtifactWorkspaceRuntimeView({
  provided: SessionExecutions,
  runtimeSessionId,
  triggerId,
  triggerKind,
  surface
}: ArtifactWorkspaceRuntimeViewProps & { provided: ExecutionHooks }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [attempt, setAttempt] = useState(0);
  const [requestScope] = useState(createArtifactWorkspaceRequestScope);
  const [admitted, setAdmitted] = useState<AgentExecutionView>();
  const [executionId, setExecutionId] = useState<string>();
  const requestedKey = useRef<string | undefined>(undefined);
  const trigger = SessionExecutions.useTriggerAgentExecution();
  const execution = SessionExecutions.useAgentExecution(executionId, {
    enabled: Boolean(executionId)
  });
  const current = execution.data ?? admitted;
  const status = current?.status;
  const result = SessionExecutions.useAgentExecutionResult(executionId, {
    enabled: status === 'succeeded'
  });
  const requestKey = useMemo(
    () => `app:workspace:${runtimeSessionId}:${surface.id}:${requestScope}:${attempt}`,
    [attempt, requestScope, runtimeSessionId, surface.id]
  );

  useEffect(() => {
    if (requestedKey.current === requestKey) return;
    requestedKey.current = requestKey;
    setAdmitted(undefined);
    setExecutionId(undefined);
    void trigger
      .mutateAsync({
        runtimeSessionId,
        triggerId,
        kind: triggerKind,
        requestKey,
        payload: {
          action: 'open_workspace',
          surfaceId: surface.id,
          serviceName: surface.serviceName,
          path: surface.servicePath
        }
      })
      .then((value) => {
        setAdmitted(value);
        setExecutionId(value.id);
      })
      .catch(() => undefined);
  }, [requestKey, runtimeSessionId, surface, trigger.mutateAsync, triggerId, triggerKind]);

  const retry = () => setAttempt((value) => value + 1);

  if (trigger.error && !current) {
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('无法打开智能体工作区')}
        description={trigger.error.message}
        actions={
          <Button type="primary" onClick={retry}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    );
  }

  if (!current || !status || !['succeeded', ...failedStatuses].includes(status)) {
    return <StartingView starting errorMessage={undefined} onRetry={retry} />;
  }

  if (failedStatuses.has(status)) {
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('智能体工作区启动失败')}
        description={
          (current.failureCode && runFailureLabel(current.failureCode)) ||
          (status === 'cancelled'
            ? interfaceCopy('执行已取消')
            : status === 'dead_letter'
              ? interfaceCopy('执行未完成')
              : interfaceCopy('执行失败'))
        }
        actions={
          <Button type="primary" onClick={retry}>
            {interfaceCopy('重新启动')}
          </Button>
        }
      />
    );
  }

  if (result.error) {
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('工作区入口解析失败')}
        description={result.error.message}
        actions={
          <Button type="primary" onClick={() => void result.refetch()}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    );
  }

  if (!result.data) {
    return <StartingView starting onRetry={retry} />;
  }

  const workspace = resolveArtifactWorkspace(result.data.payload, surface);
  if (!workspace?.ok) {
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('工作区页面不可用')}
        description={workspace?.message || '暂时无法获取工作区地址，请重新加载。'}
        actions={
          <Button type="primary" onClick={() => void result.refetch()}>
            {interfaceCopy('重新解析')}
          </Button>
        }
      />
    );
  }

  return (
    <Flex vertical style={{ flex: 1, minHeight: 0, minWidth: 0, width: '100%' }}>
      <WorkspaceSurfaceBody
        surface={surface}
        unifiedState="running"
        stableUrl={workspace.stableUrl}
        embeddedUrl={workspace.embeddedUrl}
        desiredRunning
        onActivity={() => execution.refetch()}
        onRetry={() => void result.refetch()}
      />
    </Flex>
  );
}

function createArtifactWorkspaceRequestScope(): string {
  return createClientCorrelationToken();
}
