import { statfs as statfsNode } from 'node:fs/promises';
import path from 'node:path';

/**
 * Default project workspace root selection (feat/project-default-workspace).
 *
 * The host resolves ONE parent directory under which every auto-created
 * project workspace lives. Selection is a strict ladder with a recorded
 * reason per level, so the UI can always answer "why D?":
 *
 *   L0 configured-root    personal.workspaceRoot is set — the user's own
 *                         decision always wins, never re-probed for admission.
 *   L1 d-drive            D: exists and free space ≥ threshold (default 8 GiB).
 *   L2 largest-drive      the free-space maximum over all other probed drive
 *                         letters (system drive excluded; removable drives
 *                         are NOT excluded — pin personal.workspaceRoot
 *                         instead if a removable volume must be avoided).
 *   L3 data-root-fallback <dataRoot>/workspaces — the volume that is already
 *   (non-Windows)         known to exist and be writable.
 *
 * Degradation rule: a failed statfs means "cannot use this volume", never
 * "free space unknown, admit anyway" — the same discipline as
 * measurePersonalDataCapacity (dataroot.ts). Every failure moves to the next
 * rung; the ladder always terminates at L3, whose volume is the data root
 * that ensurePersonalDataLayout has already created.
 */

export type WorkspaceRootSource =
  'configured-root' | 'd-drive' | 'largest-drive' | 'data-root-fallback';

export interface WorkspaceVolumeStats {
  readonly freeBytes: number;
  readonly totalBytes: number;
}

/** Injectable so tests drive the ladder without real drives. */
export type StatFsPort = (path: string) => Promise<WorkspaceVolumeStats>;

export const WORKSPACE_ROOT_DIR_NAME = 'KeeCoWorkspaces';
export const WORKSPACE_FALLBACK_DIR_NAME = 'workspaces';

/**
 * Default L1 threshold for preferring D:. Configured values below the 1 GiB
 * floor are clamped instead of admitted silently, mirroring the personal data
 * capacity policy's absolute working-set line.
 */
export const WORKSPACE_MIN_FREE_DEFAULT_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB

export function resolveWorkspaceMinFreeBytes(
  configured?: number | undefined,
  floorBytes = 1024 * 1024 * 1024
): number {
  if (configured !== undefined) {
    if (!Number.isSafeInteger(configured) || configured <= 0)
      throw new TypeError('personal.workspacePolicy.minFreeBytes must be a positive safe integer');
  }
  return Math.max(floorBytes, configured ?? WORKSPACE_MIN_FREE_DEFAULT_BYTES);
}

export interface WorkspaceRootResolution {
  /** Absolute parent directory; project workspace folders are created inside. */
  readonly root: string;
  readonly source: WorkspaceRootSource;
  /** Free bytes of the chosen volume; null only when statfs is unavailable for it. */
  readonly freeBytes: number | null;
  /** The L1 threshold that was applied (also surfaced so UI copy stays truthful). */
  readonly thresholdBytes: number;
}

const WINDOWS_DRIVE_LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('');

function windowsDriveRoots(systemDrive?: string): { d: string; candidates: string[] } {
  const system = `${(systemDrive ?? process.env.SystemDrive ?? 'C:').toUpperCase().replace('\\', '')}\\`;
  // D first (candidate order is also the tie-break order for L2).
  const d = 'D:\\';
  const candidates = WINDOWS_DRIVE_LETTERS.map((letter) => `${letter}:\\`).filter(
    (candidate) => candidate !== system
  );
  return { d, candidates };
}

/**
 * Pure ladder core. `statfs` is injected; every rejection of a candidate
 * degrades to the next rung. The function never throws for "volume missing":
 * only L3 remains, and the caller guarantees the data root exists.
 */
export async function selectWorkspaceRoot(input: {
  readonly dataRoot: string;
  readonly configuredRoot?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly statfs: StatFsPort;
  readonly thresholdBytes: number;
  /** Test seam for the excluded system volume; defaults to %SystemDrive%. */
  readonly systemDrive?: string;
}): Promise<WorkspaceRootResolution> {
  const { dataRoot, configuredRoot, platform, statfs, thresholdBytes } = input;
  const pathApi = platform === 'win32' ? path.win32 : path;
  if (configuredRoot !== undefined && configuredRoot !== '') {
    if (!pathApi.isAbsolute(configuredRoot))
      throw new TypeError('personal.workspaceRoot must be an absolute path');
    return measure(statfs, pathApi.resolve(configuredRoot), 'configured-root', thresholdBytes);
  }
  const fallback = (): WorkspaceRootResolution => ({
    root: pathApi.resolve(pathApi.join(pathApi.resolve(dataRoot), WORKSPACE_FALLBACK_DIR_NAME)),
    source: 'data-root-fallback',
    freeBytes: null,
    thresholdBytes
  });
  if (platform !== 'win32') return fallback();
  const { d, candidates } = windowsDriveRoots(input.systemDrive);
  // L1: D with headroom.
  const dStats = await tryStatfs(statfs, d);
  if (dStats && dStats.freeBytes >= thresholdBytes)
    return {
      root: pathApi.join(d, WORKSPACE_ROOT_DIR_NAME),
      source: 'd-drive',
      freeBytes: dStats.freeBytes,
      thresholdBytes
    };
  // L2: free-space maximum over every other probed letter (D competes again;
  // removable drives are deliberately NOT excluded — pin workspaceRoot instead).
  let best: { root: string; freeBytes: number } | null = null;
  for (const candidate of candidates) {
    const stats = await tryStatfs(statfs, candidate);
    if (!stats) continue;
    if (!best || stats.freeBytes > best.freeBytes)
      best = { root: candidate, freeBytes: stats.freeBytes };
  }
  if (best)
    return {
      root: pathApi.join(best.root, WORKSPACE_ROOT_DIR_NAME),
      source: 'largest-drive',
      freeBytes: best.freeBytes,
      thresholdBytes
    };
  return fallback();
}

async function tryStatfs(statfs: StatFsPort, path: string): Promise<WorkspaceVolumeStats | null> {
  try {
    return await statfs(path);
  } catch {
    return null; // missing volume, no medium, inaccessible — degrade, never admit
  }
}

async function measure(
  statfs: StatFsPort,
  root: string,
  source: WorkspaceRootSource,
  thresholdBytes: number
): Promise<WorkspaceRootResolution> {
  const stats = await tryStatfs(statfs, root);
  return { root, source, freeBytes: stats?.freeBytes ?? null, thresholdBytes };
}

/** Node default statfs port: failures propagate to the ladder as degradation. */
export const nodeStatFs: StatFsPort = async (path) => {
  const stats = await statfsNode(path);
  return {
    freeBytes: Number(stats.bsize) * Number(stats.bavail),
    totalBytes: Number(stats.bsize) * Number(stats.blocks)
  };
};
