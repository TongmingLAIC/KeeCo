import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import type { ComponentType, ReactNode } from 'react';
import type { PluginCatalogSection } from '@keeco/contracts';
import { mobileDevicePluginOrigins } from '@keeco/contracts/mobile-device';

type Display = {
  detailParams?: Record<string, string>;
  searchAliases?: string[];
  examples?: (string | { title: string; prompt: string })[];
  preview?: {
    title: string;
    summary: string;
    feature: string;
    openLabel: string;
    createLabel?: string;
    steps: { caption: string; title: string; body: string; footer: string; fill: string }[];
  };
  exchange?: { outbound: string; inbound: string };
  featuredName?: string;
  fallbackName?: string;
  section?: PluginCatalogSection;
};
const contributions = import.meta.glob<Record<string, Display>>(
  ['../../*/catalog-display.json', '../../system/*/*/catalog-display.json'],
  { eager: true, import: 'default' }
);
const displays = new Map(Object.values(contributions).flatMap((item) => Object.entries(item)));
export const bundledCatalogDisplay = (key: string | undefined) =>
  key ? displays.get(key) : undefined;

// Older catalog revisions and Cordis inventory rows can lack a declared purpose.
type LegacyPurpose = 'integrations' | 'content' | 'tasks' | 'agents' | 'platform';
const domains: Record<LegacyPurpose, string[]> = {
  integrations: [
    'browser',
    'browser-use',
    'computer',
    'computer-use',
    'connections',
    'connectors',
    'starmap',
    'device-execution',
    'device-actions',
    'github',
    'gitee',
    'http-request',
    'tencent-meeting',
    'feishu',
    'directory',
    'contacts',
    'sms',
    'system-contacts',
    'system-sms',
    'system-device-actions',
    'channels',
    'klein',
    'linkee-community',
    'protocol-a2a'
  ],
  content: [
    'data',
    'document',
    'documents',
    'office',
    'files',
    'personal-files',
    'projects',
    'project-files',
    'whiteboard',
    'photos',
    'system-photos',
    'knowledge',
    'knowledge-subscription',
    'websearch',
    'research',
    'speech'
  ],
  tasks: [
    'calendar',
    'system-calendar',
    'agenda',
    'meeting-agenda',
    'meeting',
    'todos',
    'personal-todos',
    'notifications',
    'automation',
    'workflows',
    'workflow-runs',
    'work-management'
  ],
  agents: [
    'agents',
    'sessions',
    'memory',
    'coding',
    'agent-driver',
    'agent-runs',
    'agent-context',
    'agent-creator',
    'skill-creator',
    'agent-optimizer',
    'skill-optimizer',
    'creator-runtime',
    'optimization-runtime',
    'conversion',
    'skills',
    'external-agents',
    'intent-router',
    'model-routing',
    'model-gateway',
    'personal-local-model-catalog',
    'personal-local-sessions',
    'evaluation',
    'bench-skillsbench',
    'session-commands',
    'LlmRuntime',
    'AgentLoop',
    'AgentRegistry',
    'SystemPrompt',
    'ToolRuntime',
    'SessionStore',
    'SessionProjectionRegistry'
  ],
  platform: [
    'monitor',
    'foundation',
    'identity',
    'plugin-platform',
    'plugin-resources',
    'storage-sqlite',
    'credentials',
    'permissions',
    'execution-plane',
    'execution-binding',
    'genui',
    'tags',
    'Loader',
    'TrustedLoader'
  ]
};
const byDomain = new Map<string, LegacyPurpose>();
for (const [purpose, names] of Object.entries(domains))
  for (const name of names) byDomain.set(name, purpose as LegacyPurpose);
for (const [name, origin] of Object.entries(mobileDevicePluginOrigins)) {
  const purpose = origin === 'alarms' ? 'tasks' : (byDomain.get(origin) ?? 'integrations');
  byDomain.set(name, purpose);
  byDomain.set('system-' + name, purpose);
}

export const legacyCatalogPurpose = (key: string) => byDomain.get(key);
export const generatedPackageSection = (generator: string | undefined) =>
  generator === 'Klein' || generator === 'AppWeave';

export interface CatalogWorkspace {
  detail: CatalogDetailProvider;
  path: string;
  Page: ComponentType<{
    Header: ComponentType<{
      title: string;
      back?: { label: string; onBack: () => void };
      actions?: ReactNode;
      primaryAction?: ReactNode;
    }>;
  }>;
}

export const bundledCatalogWorkspaces = Object.values(
  import.meta.glob<CatalogWorkspace>('../../*/client/catalog-workspace.tsx', {
    eager: true,
    import: 'default'
  })
);

export { default as guideSections } from './guide-sections.json';
export type { GuideItem, PluginGuide } from './guide';
export const loadPluginGuides = () => import('./guide').then(({ guides }) => guides);
