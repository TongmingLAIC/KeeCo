import {
  Activity,
  Bot,
  Building2,
  ChartColumn,
  ClipboardList,
  Cloud,
  CreditCard,
  Globe,
  Grid2X2,
  History,
  KeyRound,
  House,
  Layers,
  Link2,
  MessageSquare,
  Mic,
  Monitor,
  MousePointer2,
  Plug,
  Puzzle,
  Repeat,
  Share2,
  ShieldCheck,
  Users,
  Workflow,
  Zap
} from 'lucide-react';
import type { AdminNavigationItemDefinition } from '@keeco/shared/menu/consoleNavigation';
import { tenantRoute } from '@keeco/shared/menu/consoleRoutes';

import { tenantApplications, type TenantPageId, type TenantApplicationId } from './applications';

const groups: Record<TenantApplicationId, AdminNavigationItemDefinition['group']> = {
  'tenant.overview': 'workbench',
  'tenant.models-and-providers': 'ai-resources',
  'tenant.agent-apps': 'agent-apps',
  'tenant.organization': 'organization',
  'tenant.devices': 'devices',
  'tenant.cost-governance': 'cost-governance',
  'tenant.audit': 'security-audit',
  'tenant.settings': 'tenant-settings'
};

const presentation: Record<TenantPageId, [AdminNavigationItemDefinition['icon'], string]> = {
  overview: [House, 'nav.tenant.overview'],
  endpoints: [Cloud, 'nav.tenant.endpoints'],
  models: [Bot, 'nav.tenant.models'],
  'model-services': [Grid2X2, 'nav.tenant.modelServices'],
  traces: [Activity, 'nav.tenant.traces'],
  'service-accounts': [KeyRound, 'nav.tenant.serviceAccounts'],
  'gateway-security': [ShieldCheck, 'nav.tenant.gatewaySecurity'],
  'speech-recognition': [Mic, 'nav.tenant.speechRecognition'],
  'agent-center': [Bot, 'nav.tenant.agentCenter'],
  workflows: [Workflow, 'nav.tenant.workflows'],
  observability: [Activity, 'nav.tenant.agentRuntimeObservability'],
  'session-monitor': [MessageSquare, 'nav.tenant.sessionMonitor'],
  plugins: [Puzzle, 'nav.tenant.plugins'],
  skills: [Zap, 'nav.tenant.skills'],
  users: [Users, 'nav.tenant.users'],
  teams: [Building2, 'nav.tenant.teams'],
  'login-events': [History, 'nav.tenant.loginEvents'],
  'interaction-ops': [Monitor, 'nav.tenant.interactionOps'],
  'interaction-endpoints': [Globe, 'nav.tenant.interactionEndpoints'],
  'interaction-devices': [Share2, 'nav.tenant.interactionDevices'],
  'node-pairing': [Link2, 'nav.tenant.nodePairing'],
  'computer-use-guide': [MousePointer2, 'nav.tenant.computerUseGuide'],
  usage: [ChartColumn, 'nav.tenant.usage'],
  quotas: [CreditCard, 'nav.tenant.quotas'],
  'exchange-rates': [Repeat, 'nav.tenant.exchangeRates'],
  'capability-policies': [ShieldCheck, 'nav.tenant.capabilityPolicies'],
  audit: [ClipboardList, 'nav.tenant.audit'],
  'enterprise-integration': [Plug, 'nav.tenant.enterpriseIntegration'],
  tags: [Layers, 'nav.tenant.tags']
};

export function buildTenantNavigation(tenantId: string): AdminNavigationItemDefinition[] {
  return tenantApplications.flatMap((app) =>
    app.pages.map((page): AdminNavigationItemDefinition => {
      const [icon, i18nKey] = presentation[page.id];
      return {
        key: page.id === 'observability' ? 'agent-runtime-observability' : page.id,
        view: 'tenant',
        group: groups[app.id],
        icon,
        i18nKey,
        fallbackLabel: page.label,
        to: tenantRoute(tenantId, page.path),
        activePaths: page.details?.map((path) => tenantRoute('', path)),
        requiredAnyPermissions: page.permissions,
        searchAliases: page.aliases
      };
    })
  );
}
