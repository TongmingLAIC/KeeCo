import { settingsSectionFor } from '../settings/settingsNavigation';
import { Navigate, useLocation } from 'react-router-dom';
import { UserTaskDefaultsSettingsPage } from '../shells/UserTaskDefaultsSettings';
import { useMobileForm } from '../../shared/hooks/useMobileForm';

export default function SettingsPage() {
  const location = useLocation();
  const compact = useMobileForm();
  const migratedHref = migratedSettingsHref(location.search);
  if (migratedHref) return <Navigate to={migratedHref} replace />;
  const requested = compact
    ? new URLSearchParams(location.search).get('section') || 'general'
    : settingsSectionFor(location.pathname, location.search, location.hash);
  const section = [
    'general',
    'appearance',
    'preferences',
    'voice',
    'performance',
    'about'
  ].includes(requested)
    ? requested
    : 'general';
  return <UserTaskDefaultsSettingsPage section={section} />;
}

export function migratedSettingsHref(search: string): string | undefined {
  switch (new URLSearchParams(search).get('section')) {
    case 'authorizations':
      return '/settings/capabilities/plugins';
    case 'external-agents':
      return '/market/agents?tab=local';
    case 'models':
      return '/settings/models';
    case 'plugins':
      return '/market/plugins';
    case 'skills':
      return '/market/skills';
    case 'agents':
      return '/market/agents';
    case 'workflows':
      return '/market/workflows';
    case 'knowledge':
      return '/knowledge';
    case 'downloads':
      return '/settings?section=about';
    case 'account':
      return '/profile';
    case 'model-access':
      return '/settings/models';
    case 'api-keys':
      return '/profile/api-keys';
    case 'notifications':
      return '/notifications';
    case 'memory':
      return '/memory';
    default:
      return undefined;
  }
}
