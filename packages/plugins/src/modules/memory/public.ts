export const memoryManagement = {
  key: 'keeco.memory',
  name: '记忆',
  version: '0.1.0',
  consequence:
    '停用后停止记忆注入、读写、整理和使用记录查看；已有数据保留。依赖记忆的任务可能等待或失败。',
  href: '/memory/personal'
} as const;

export const memoryProjection = {
  key: memoryManagement.key,
  version: memoryManagement.version,
  uiService: 'memory',
  management: memoryManagement
} as const;

// This identifies the connection preset, never proof of identity or authority.
// Reserved declaration for the host-owned process; the runtime pins its actual loopback peer.
export const hostedMemoryDeclaration = 'https://linkeemem.invalid/owned/mcp';

export const memoryMcpServerName = 'LinkeeMem';

export const linkeeMemConnection = {
  serverName: 'linkeemem',
  profile: '2025-06-18'
} as const;

export const linkeeMemWorkspaceSurface = {
  slot: 'market.section',
  id: 'linkeemem.workspace'
} as const;

export function linkeeMemPluginHref(connection?: string) {
  const params = new URLSearchParams({ plugin: linkeeMemConnection.serverName });
  if (connection) params.set('connection', connection);
  return '/market/plugins?' + params;
}

export function linkeeMemWorkspaceHref(
  libraryId?: string | null,
  view?: LibrarySection,
  materials = false
) {
  const query = materials
    ? new URLSearchParams()
    : new URLSearchParams({ plugin: linkeeMemConnection.serverName, panel: 'memory' });
  if (libraryId) {
    query.set('library', libraryId);
    if (view) query.set('view', view);
  } else query.set('view', 'libraries');
  return (materials ? '/memory/personal?' : '/market/plugins?') + query;
}

export function isLinkeeMemRegistration(packageKey: string, componentId: string) {
  return (
    (packageKey === linkeeMemConnection.serverName ||
      /^custom-mcp-[a-f0-9]{40}$/.test(packageKey)) &&
    componentId === 'mcp:' + linkeeMemConnection.serverName
  );
}

export function memoryToolPrefix(packageKey: string, componentId: string) {
  if (isLinkeeMemRegistration(packageKey, componentId)) return linkeeMemConnection.serverName;
}

import type { LibrarySection } from '../../libraries/memory-status.js';
export * from '../../libraries/memory-status.js';
export { parseCollaborationPreference } from './collaboration.js';
export * from './work-methods.js';
