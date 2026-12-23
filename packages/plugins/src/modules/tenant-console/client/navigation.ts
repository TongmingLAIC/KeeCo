import {
  consoleGlyphs,
  type AdminNavigationItemDefinition
} from '@keeco/shared/menu/consoleNavigation';
import { tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import { consoleIconNames } from '../../../libraries/console/client/iconNames';
import { tenantApplications, type TenantPageId, type TenantApplicationId } from './applications';

const groups: Record<TenantApplicationId, AdminNavigationItemDefinition['group']> = {
  'tenant.overview': 'workbench',
  'tenant.models-and-providers': 'ai-resources',
  'tenant.agent-apps': 'agent-apps',
  'tenant.monitoring': 'monitoring',
  'tenant.organization': 'organization',
  'tenant.devices': 'devices',
  'tenant.cost-governance': 'cost-governance',
  'tenant.audit': 'security-audit',
  'tenant.settings': 'tenant-settings'
};

const pageLabels: Record<TenantPageId, string> = {
  overview: 'nav.tenant.overview',
  endpoints: 'nav.tenant.endpoints',
  models: 'nav.tenant.models',
  'model-services': 'nav.tenant.modelServices',
  'service-accounts': 'nav.tenant.serviceAccounts',
  'gateway-security': 'nav.tenant.gatewaySecurity',
  'speech-recognition': 'nav.tenant.speechRecognition',
  'agent-center': 'nav.tenant.agentCenter',
  workflows: 'nav.tenant.workflows',
  plugins: 'nav.tenant.plugins',
  skills: 'nav.tenant.skills',
  observability: 'nav.tenant.agentRuntimeObservability',
  'session-monitor': 'nav.tenant.sessionMonitor',
  traces: 'nav.tenant.traces',
  users: 'nav.tenant.users',
  teams: 'nav.tenant.teams',
  'login-events': 'nav.tenant.loginEvents',
  'interaction-ops': 'nav.tenant.interactionOps',
  'interaction-endpoints': 'nav.tenant.interactionEndpoints',
  'interaction-devices': 'nav.tenant.interactionDevices',
  'node-pairing': 'nav.tenant.nodePairing',
  'computer-use-guide': 'nav.tenant.computerUseGuide',
  usage: 'nav.tenant.usage',
  quotas: 'nav.tenant.quotas',
  'exchange-rates': 'nav.tenant.exchangeRates',
  'resource-grants': 'nav.tenant.resourceGrants',
  audit: 'nav.tenant.audit',
  'enterprise-integration': 'nav.tenant.enterpriseIntegration',
  tags: 'nav.tenant.tags'
};

const enterpriseLabels: Partial<Record<TenantPageId, string>> = {
  usage: 'nav.tenant.enterpriseUsage',
  audit: 'nav.tenant.enterpriseAudit'
};

export function buildTenantNavigation(
  tenantId: string,
  enterprise = false
): AdminNavigationItemDefinition[] {
  return tenantApplications.flatMap((app) =>
    app.pages.map((page): AdminNavigationItemDefinition => ({
      key: page.id === 'observability' ? 'agent-runtime-observability' : page.id,
      view: 'tenant',
      group: groups[app.id],
      icon: consoleGlyphs[consoleIconNames.page[page.id]],
      i18nKey: (enterprise ? enterpriseLabels[page.id] : undefined) ?? pageLabels[page.id],
      fallbackLabel: page.label,
      to: tenantRoute(tenantId, page.path),
      activePaths: page.details?.map((path) => tenantRoute('', path)),
      requiredAnyPermissions: page.permissions,
      searchAliases: page.aliases
    }))
  );
}
