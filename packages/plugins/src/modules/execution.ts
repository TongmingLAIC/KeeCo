/** A directory outside the scope root that its owner granted to the session. */
export interface GrantedDirectory {
  readonly path: string;
  readonly access: 'read' | 'write';
}

/** The directory the capabilities of a session act in. Only the host resolves it, from the
 * session; no tool argument names a root. */
export interface SessionScope {
  kind: 'project' | 'session-folder' | 'session-workspace';
  id: string;
  revision: number;
  root: string;
  directories: readonly GrantedDirectory[];
  /** Content digest by path of every file a test suite can cover. */
  sourceFiles?(): Promise<Readonly<Record<string, string>>>;
  /** The scope is still the same directory of the same session. */
  validate(): Promise<void>;
  /** The rules its owner places on work inside it. */
  authorize(): Promise<void>;
}

/** An installed toolchain found by the host: readable and executable, never writable. */
export interface Toolchain {
  readonly kind: string;
  readonly directories: readonly string[];
  readonly bin: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface ExecutionLimits {
  /** Processes the run may have at once. */
  readonly processes: number;
  /** Resident memory of all its processes together. */
  readonly memoryBytes: number;
  /** Scheduling priority, 0 to 19, so interactive work of the user keeps the processor. */
  readonly niceness: number;
}

/** What an executor may do for one call. Authorization issues it and an executor carries it
 * out without deciding anything itself; without a grant nothing runs. */
export interface ExecutionGrant {
  readonly root: string;
  readonly directories: readonly GrantedDirectory[];
  readonly toolchains: readonly Toolchain[];
  /** Name patterns that are neither readable nor writable below the root, a granted directory
   * or a toolchain. */
  readonly protectedNames: readonly string[];
  readonly repositoryMetadata: 'protected' | 'writable';
  /** The only hosts reachable, over HTTPS. Empty means no network. */
  readonly httpsHosts: readonly string[];
  readonly limits: ExecutionLimits;
}
