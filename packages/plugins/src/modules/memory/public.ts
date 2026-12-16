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

export type LibrarySection = 'graph' | 'memories' | 'passages' | 'experiences' | 'skills';
export interface MemoryConsoleGraphAccess {
  target: { endpoint: string; profile: string; revision: string } | null;
  grant: { id: string; endpoint: string; profile: string; active: boolean } | null;
}
export interface LibraryAccess {
  sections: LibrarySection[];
  listMemories?: true;
  createExperience: boolean;
  saveSkill: boolean;
  readDocuments?: true;
  documentIndex?: true;
  evolutionStatus?: true;
  searchDocuments?: false;
}

export interface MemoryLibraryRegistration {
  coreMemoryClient?: true;
  hostedMemory?: true;
  installationId: string;
  packageId: string;
  packageKey: string;
  name: string;
  status: string;
  access: LibraryAccess;
  canBrowse: boolean;
  serverOrigin?: string;
  /** Present only for a live binding of this installation revision. */
  availableToolCount?: number;
}

export type MemoryServerStatus = {
  state:
    | 'starting'
    | 'running'
    | 'client'
    | 'connected'
    | 'embedded'
    | 'stopped'
    | 'failed'
    | 'unavailable';
  reason?: 'engine' | 'listener' | 'discovery' | 'connection' | 'host';
  libraryId?: string;
  endpoint?: string;
  requiresAuthorization?: boolean;
  installationId?: string;
  /** Where clients reach the service of this host: its MCP listener. */
  origin?: string;
  /** Where the memory engine the host runs listens. It is the server of the hosted library, not an address for clients. */
  engineOrigin?: string;
  localServer?: Pick<
    MemoryServerStatus,
    'state' | 'origin' | 'engineOrigin' | 'reason' | 'libraryId' | 'activity'
  >;
  /** The latest server-mode start this host process attempted, in progress or finished. */
  activity?: MemoryStartActivity;
};

/** Where one server-mode start is, in the order the host runs it. */
export type MemoryStartStage =
  'plugin' | 'listener' | 'environment' | 'launch' | 'register' | 'connect' | 'enable';

export interface MemoryStartFailure {
  /** Stable category; `detail` carries the upstream code when there is one. */
  code: string;
  stage: MemoryStartStage;
  detail?: string;
  at: string;
}

export interface MemoryStartActivity {
  stage: MemoryStartStage;
  startedAt: string;
  failure?: MemoryStartFailure;
}

/** A start failure that keeps its cause. Hosts log `code`; `detail` is for the owner only. */
export class MemoryStartError extends Error {
  constructor(
    readonly code: string,
    readonly stage: MemoryStartStage,
    readonly detail?: string
  ) {
    super(code);
    this.name = 'MemoryStartError';
  }
}

export { parseCollaborationPreference } from './collaboration.js';
export * from './work-methods.js';
