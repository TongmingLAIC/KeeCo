/** Type declarations for scripts/check-container.mjs (D01 ownership). */

/** Result of walking a context tree under the whitelist ignore rules. */
export interface ContextWalkResult {
  /** Files the Docker context builder would include. */
  included: string[];
  /** Paths excluded (pruned directories are recorded at the pruned ancestor). */
  excluded: string[];
}

/** One parsed COPY instruction of a Dockerfile stage. */
export interface DockerfileCopy {
  flags: Record<string, string>;
  /** Source tokens in written order (flags removed, destination removed). */
  sources: string[];
  /** Destination path as written. */
  dest: string;
}

/** One parsed stage of a multi-stage Dockerfile. */
export interface DockerfileStage {
  from: string;
  name: string | null;
  copies: DockerfileCopy[];
  runs: string[];
}

/** Violation list shared by the individual checks. */
export interface Violations {
  violations: string[];
}

/** Result of checkWorkspaceManifestCoverage. */
export interface ManifestCoverageResult {
  violations: string[];
  /** Every workspace manifest found under the root workspaces globs. */
  manifestPaths: string[];
  /** Workspace trees the Dockerfile copies generically. */
  trees: string[];
}

/** Result of checkSymlinksInRoots. */
export interface SymlinkCheckResult {
  violations: string[];
  /** Workspace-relative paths of every symlink encountered. */
  links: string[];
}

/**
 * True when the context walk would EXCLUDE relPath. Implements the subset of
 * Docker ignore semantics this delivery relies on: negation (leading !), last
 * match wins, single-star within one segment, double-star any-depth suffix,
 * and directory pruning (a file under an excluded directory stays excluded).
 * A subset by design — real Docker context behavior is verified separately
 * with a marker probe build, not by this function.
 */
export function isContextDenied(patterns: string[], relPath: string): boolean;

/** Walks a directory tree honoring the ignore rules the way Docker prunes. */
export function evaluateContextWalk(rootDir: string, ignoreText: string): ContextWalkResult;

/** Parses stages and COPY/RUN instructions; enough structure for the checks. */
export function parseDockerfile(text: string): DockerfileStage[];

export function findStage(stages: DockerfileStage[], name: string): DockerfileStage | null;

/** The workspace trees (apps/packages/src) the build stage copies as a whole. */
export function buildTreeCopies(text: string): string[];

/**
 * Every workspace of the root manifest exists on disk and lies inside a tree
 * the Dockerfile copies generically; directories without a manifest are named.
 */
export function checkWorkspaceManifestCoverage(repo: string): Promise<ManifestCoverageResult>;

/** Real-repo sanity: required deny rules present, build inputs includable. */
export function checkContextRules(repo: string): Promise<Violations>;

/** Runtime stage ships required assets, no build-only trees, sane metadata. */
export function checkRuntimeLayout(text: string): Violations;

/**
 * Walks the copied roots of a layout that mirrors the final image and flags
 * every symlink that dangles or escapes the copied roots.
 */
export function checkSymlinksInRoots(rootDir: string, roots: string[]): SymlinkCheckResult;

interface LockEntry {
  link?: boolean;
  resolved?: string;
  optional?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** Lock locations the server workspaces resolve, each mapped to the location that reached it. */
export function serverPackageClosure(
  packages: Record<string, LockEntry>
): Map<string, string | null>;

/** Names the edge that pulls a browser-only package into the server closure. */
export function checkServerPackages(
  packages: Record<string, LockEntry>
): Violations & { closure: Map<string, string | null> };

/** Removes every node_modules entry outside the server closure under `root`. */
export function pruneServerPackages(root: string): Violations & {
  removed: string[];
  kept: number;
};

/** Orchestrates every real-repo check; used by the CLI and the tests. */
export function runStaticChecks(
  repo?: string
): Promise<{ violations: string[]; coverage: ManifestCoverageResult }>;

/** Seeds three bad links plus one healthy link; the detector must flag
 *  exactly the three. Returns the detector output over the fixture. */
export function buildSymlinkFixture(): SymlinkCheckResult;
