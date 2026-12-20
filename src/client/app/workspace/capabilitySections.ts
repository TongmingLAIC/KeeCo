export const capabilitySections = [
  { key: 'skills', label: '技能' },
  { key: 'plugins', label: '插件' },
  { key: 'agents', label: '智能体' },
  { key: 'workflows', label: '工作流' },
  { key: 'mcp', label: 'MCP' },
  { key: 'models', label: '模型服务' },
  { key: 'creator', label: '创作者中心' }
] as const;

/** The directories that list a kind of capability. Workflows and the creator center render on their own. */
export type CatalogCategory = Exclude<
  (typeof capabilitySections)[number]['key'],
  'workflows' | 'creator' | 'models'
>;

export function capabilitySection(pathname: string) {
  return capabilitySections.find((section) => pathname === `/market/${section.key}`);
}

export const catalogCopy = {
  plugins: {
    name: '插件',
    title: '插件',
    discover: '发现插件',
    settings: '插件设置',
    back: '返回插件目录'
  },
  agents: {
    name: '智能体',
    title: '智能体',
    discover: '发现智能体',
    settings: '智能体设置',
    back: '返回智能体目录'
  },
  skills: {
    name: '技能',
    title: '技能',
    discover: '发现技能',
    settings: '技能设置',
    back: '返回技能目录'
  },
  mcp: {
    name: 'MCP',
    title: 'MCP',
    discover: '发现 MCP',
    settings: 'MCP 设置',
    back: '返回 MCP 目录'
  }
} as const;
