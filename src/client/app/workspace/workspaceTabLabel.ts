import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionTab } from './useWorkspaceTabs';
/** Display disambiguation never changes authoritative resource identity or stored names. */
export function workspaceTabLabel(tab: SessionTab, tabs: SessionTab[]) {
  const fixed: Partial<Record<SessionTab['kind'], string>> = {
    start: '工具',
    changes: '产物与变更',
    goals: '目标与续行',
    participants: '参与与权限',
    fork: '会话分支',
    browser: '浏览器',
    computer: '电脑操作',
    git: '源代码管理',
    'project-files': '文件',
    'project-environment': '项目依赖',
    'editor-container': '编辑器',
    'browser-container': '浏览器',
    'terminal-container': '终端',
    settings: '设置'
  };
  if (tab.kind === 'plugin') {
    const label = interfaceCopy(tab.title);
    return { label, description: label };
  }
  const source = fixed[tab.kind];
  // Start tabs persist their creation-time title ('新标签页' before the
  // 工具 rename): both stored spellings resolve to the live label.
  const legacyTitles =
    tab.kind === 'start'
      ? ['新标签页', interfaceCopy('新标签页', {}, 'zh-CN'), interfaceCopy('新标签页', {}, 'en-US')]
      : tab.kind === 'computer'
        ? ['Computer Use']
        : [];
  if (
    source &&
    // Container titles are managed placeholders; legacy storage may still carry the
    // retired 编辑器 title, so the files container label never falls back to it.
    (tab.kind === 'editor-container' ||
      [
        source,
        interfaceCopy(source, {}, 'zh-CN'),
        interfaceCopy(source, {}, 'en-US'),
        ...legacyTitles
      ].includes(tab.title))
  ) {
    const label = interfaceCopy(source);
    return { label, description: label };
  }
  if (tab.kind === 'interaction-resource') {
    const peers = tabs.filter((other) => other.kind === tab.kind && other.title === tab.title);
    const label =
      peers.length > 1
        ? `${tab.title} · ${peers.findIndex((other) => other.key === tab.key) + 1}`
        : tab.title;
    return { label, description: label };
  }
  if (tab.kind !== 'project-file') return { label: tab.title, description: tab.title };
  const peers = tabs.filter(
    (other): other is Extract<SessionTab, { kind: 'project-file' }> =>
      other.kind === 'project-file' && other.key !== tab.key && other.title === tab.title
  );
  let label = tab.title;
  if (peers.length) {
    const parts = tab.path.split('/');
    for (let length = 2; length <= parts.length; length++) {
      label = parts.slice(-length).join('/');
      if (peers.every((other) => other.path.split('/').slice(-length).join('/') !== label)) break;
    }
    if (peers.some((other) => other.path === tab.path)) label += ` · ${tab.projectId}`;
  }
  return {
    label,
    description: interfaceCopy('{{v0}} · 项目 {{v1}}', { v0: tab.path, v1: tab.projectId })
  };
}
