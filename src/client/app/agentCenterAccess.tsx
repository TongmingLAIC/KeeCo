import { Button } from '@keeco/components/basic';
import { useTranslation } from 'react-i18next';
import type { AgentLaunchContinuation } from './agentLaunchContinuation';
import { AgentLaunchStage } from './components/AgentLaunchStage';

export function AgentAccessUnavailable({
  agentName,
  loading,
  onRetry,
  continuation
}: {
  agentName: string;
  loading?: boolean;
  onRetry: () => void;
  continuation?: AgentLaunchContinuation;
}) {
  const { t } = useTranslation();
  return (
    <AgentLaunchStage
      agentName={agentName}
      title={t('pages.agentCenterAccess.agentNotEnabledTitle', { agentName })}
      description={t('pages.agentCenterAccess.agentNotEnabledSubtitle')}
      busy={Boolean(loading)}
      currentStep={continuation ? 2 : undefined}
      status="error"
      tone="error"
      actions={
        <Button variant="outlined" loading={loading} onClick={onRetry}>
          {t('pages.agentCenterAccess.recheck')}
        </Button>
      }
    />
  );
}

export type AgentEntryLoadingPhase = 'access' | 'runtime' | 'connecting';

export function AgentAccessLoading({
  agentName,
  continuation,
  phase = 'access'
}: {
  agentName?: string;
  continuation?: AgentLaunchContinuation;
  phase?: AgentEntryLoadingPhase;
}) {
  const { t } = useTranslation();
  const copy = resolveAgentEntryLoadingCopy(phase, t);
  return (
    <AgentLaunchStage
      className="agent-access-loading"
      agentName={agentName || continuation?.agentName || '智能体'}
      title={copy.title}
      busy
      currentStep={continuation ? 2 : undefined}
      status="process"
    />
  );
}

function resolveAgentEntryLoadingCopy(
  phase: AgentEntryLoadingPhase,
  t: ReturnType<typeof useTranslation>['t']
) {
  switch (phase) {
    case 'runtime':
      return {
        title: t('pages.agentCenterAccess.checkingRuntime')
      };
    case 'connecting':
      return {
        title: t('pages.agentCenterAccess.connectingEntry')
      };
    case 'access':
      return {
        title: t('pages.agentCenterAccess.checkingAccess')
      };
  }
}
