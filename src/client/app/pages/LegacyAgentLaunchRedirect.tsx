import { Navigate, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { useAgentCatalog } from '@keeco/plugins/agents/client/hooks/catalog';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { marketAgentsPath } from '@keeco/shared/menu/marketRoutes';
import { agentMentionNavigationState } from '../agentLaunchNavigation';

export default function LegacyAgentLaunchRedirect() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const { agentId: routeId } = useParams<'agentId'>();
  const agentId = params.get('id')?.trim() || routeId?.trim() || '';
  const signedIn = useSignedIn();
  const agents = useAgentCatalog(undefined, { enabled: signedIn && Boolean(agentId) });
  if (!agentId) return <Navigate to={marketAgentsPath} replace />;
  if (!signedIn) return <GuestAccessEmpty description={t('auth.launchAfterLogin')} />;
  if (agents.isLoading) return null;
  const agent = agents.data?.find((item) => item.id === agentId || item.tenantAgentId === agentId);
  if (!agent) return <Navigate to={marketAgentsPath} replace />;
  if (hostCapability('mobileRuntime'))
    return (
      <Navigate to={marketAgentsPath + '?' + new URLSearchParams({ agent: agent.id })} replace />
    );
  return (
    <Navigate
      to="/session"
      replace
      state={agentMentionNavigationState({
        id: agent.id,
        name: agent.name,
        subtitle: agent.subtitle,
        avatarUrl: agent.avatarUrl
      })}
    />
  );
}
