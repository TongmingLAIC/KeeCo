import { settingsSectionFor } from '../settings/settingsNavigation';
import { Navigate, useLocation } from 'react-router-dom';
import { UserTaskDefaultsSettingsPage } from '../shells/UserTaskDefaultsSettings';
import { useMobileForm } from '../../shared/hooks/useMobileForm';

export default function SettingsPage() {
  const location = useLocation();
  const compact = useMobileForm();
  const migratedHref = migratedSettingsHref(location.search);
  if (migratedHref) return <Navigate to={migratedHref} state={location.state} replace />;
  const group = settingsSectionFor('/settings', location.search, location.hash);
  const detail = new URLSearchParams(location.search).get('section') ?? '';
  const section =
    compact &&
    group === 'general' &&
    ['appearance', 'preferences', 'voice', 'performance'].includes(detail)
      ? detail
      : group;
  return <UserTaskDefaultsSettingsPage section={section} />;
}

export function migratedSettingsHref(search: string): string | undefined {
  const params = new URLSearchParams(search);
  switch (params.get('section')) {
    case 'authorizations':
      return '/settings/capabilities/plugins';
    case 'external-agents':
      return '/market/agents?tab=local';
    case 'models':
    case 'model-access':
      params.delete('section');
      return '/settings/models' + (params.size ? '?' + params : '');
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
