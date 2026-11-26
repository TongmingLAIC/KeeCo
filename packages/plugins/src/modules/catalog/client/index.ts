import type { PluginCatalogSection } from '@keeco/contracts';

type Display = {
  examples?: string[];
  featuredName?: string;
  fallbackName?: string;
  section?: PluginCatalogSection;
};
const contributions = import.meta.glob<Record<string, Display>>('../../*/catalog-display.json', {
  eager: true,
  import: 'default'
});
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
    'enterprise-link',
    'device-link',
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
    'speech',
    'h2h'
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

export const legacyCatalogPurpose = (key: string) => byDomain.get(key);
export const generatedPackageSection = (generator: string | undefined) =>
  generator === 'Klein' || generator === 'AppWeave';
