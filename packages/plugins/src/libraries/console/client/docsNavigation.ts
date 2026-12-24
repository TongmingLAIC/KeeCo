import type {
  AdminNavigationGroupKey,
  AdminNavigationItemDefinition,
  AdminNavigationView
} from './navigation';
import { withRouteQuery } from '@keeco/shared/menu/consoleRoutes';

const docsSectionByGroup: Record<AdminNavigationGroupKey, string> = {
  workbench: 'workbench',
  'ai-resources': 'ai-resources',
  'agent-apps': 'agent-apps',
  monitoring: 'agent-apps',
  organization: 'organization',
  devices: 'operations',
  operations: 'operations',
  'cost-governance': 'governance',
  'security-audit': 'security',
  'platform-settings': 'settings',
  'tenant-settings': 'organization'
};

/** Documentation keeps its own sections; these pages are documented outside their menu group. */
const docsSectionOverrides: Record<AdminNavigationView, Record<string, string>> = {
  center: {},
  tenant: {
    traces: 'ai-resources',
    'interaction-endpoints': 'organization',
    'interaction-devices': 'organization',
    'node-pairing': 'organization',
    tags: 'infrastructure'
  }
};

const docsSlugOverrides: Record<AdminNavigationView, Record<string, string>> = {
  center: {
    tenants: 'workspaces'
  },
  tenant: {
    'enterprise-integration': 'enterprise-auth',
    'session-monitor': 'agent-runtime-observability'
  }
};

export function buildAdminDocsHref(
  item: Pick<AdminNavigationItemDefinition, 'group' | 'key' | 'view' | 'to'>
): string {
  const section = docsSectionOverrides[item.view][item.key] ?? docsSectionByGroup[item.group];
  const slug = docsSlugOverrides[item.view][item.key] ?? item.key;
  const tenantId =
    item.view === 'tenant'
      ? new URLSearchParams(item.to.split('?', 2)[1] ?? '').get('tid')
      : undefined;
  const docsRoot = item.view === 'center' ? '/docs/platform' : '/docs/admin';
  return withRouteQuery(`${docsRoot}/${section}/${slug}`, { tid: tenantId });
}
