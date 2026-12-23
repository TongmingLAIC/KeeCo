import type { AdminNavigationGroupKey, consoleGlyphs } from '@keeco/shared/menu/consoleNavigation';

type IconName = keyof typeof consoleGlyphs;

const group = {
  workbench: 'House',
  'ai-resources': 'Boxes',
  'agent-apps': 'LayoutGrid',
  monitoring: 'Activity',
  organization: 'UserRoundCog',
  devices: 'MonitorSmartphone',
  operations: 'ServerCog',
  'cost-governance': 'Wallet',
  'security-audit': 'ShieldCheck',
  'platform-settings': 'Settings',
  'tenant-settings': 'Settings'
} as const satisfies Record<AdminNavigationGroupKey, IconName>;

export const consoleIconNames = {
  group,
  page: {
    overview: group.workbench,
    endpoints: 'Cloud',
    models: 'Box',
    'model-services': 'Network',
    'service-accounts': 'KeyRound',
    'gateway-security': 'BrickWall',
    'speech-recognition': 'Mic',
    'agent-center': 'Bot',
    workflows: 'Workflow',
    plugins: 'Puzzle',
    skills: 'Zap',
    observability: 'CirclePlay',
    'session-monitor': 'MessageSquare',
    traces: 'Route',
    users: 'UserRound',
    teams: 'UsersRound',
    'login-events': 'History',
    'interaction-ops': 'Monitor',
    'interaction-endpoints': 'Globe',
    'interaction-devices': 'Share2',
    'node-pairing': 'Link2',
    'computer-use-guide': 'MousePointer2',
    usage: 'ChartColumn',
    quotas: 'Gauge',
    'exchange-rates': 'ArrowLeftRight',
    'resource-grants': 'UserRoundKey',
    audit: 'ScrollText',
    'enterprise-integration': 'Plug',
    tags: 'Tag',
    tenants: 'Building2',
    'model-specs': 'SlidersHorizontal',
    instances: 'Server',
    sandboxes: 'Container',
    'login-hosts': 'Earth',
    branding: 'Palette'
  },
  metric: {
    requests: 'Activity',
    tokens: 'Hash',
    cost: 'Coins'
  }
} as const satisfies Record<'group' | 'page' | 'metric', Record<string, IconName>>;
