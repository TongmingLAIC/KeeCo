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
