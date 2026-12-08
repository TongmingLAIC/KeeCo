import { describe, expect, it } from 'vitest';
import {
  resolveWorkspaceMinFreeBytes,
  selectWorkspaceRoot,
  WORKSPACE_MIN_FREE_DEFAULT_BYTES,
  WORKSPACE_ROOT_DIR_NAME,
  WORKSPACE_FALLBACK_DIR_NAME,
  type StatFsPort
} from '@keeco/storage';
import { projectWorkspaceFolderSlug, repositoryCloneDirectorySchema } from '@keeco/contracts';

const GIB = 1024 * 1024 * 1024;
const DATA_ROOT = 'C:\\Users\\u\\.keeco';
const volume = (freeBytes: number) => ({ freeBytes, totalBytes: freeBytes * 4 });
/** Probe map: present letters answer, absent letters throw like a missing volume. */
const statFsFrom =
  (entries: Record<string, { freeBytes: number; totalBytes: number }>): StatFsPort =>
  (path) => {
    const entry = entries[path.toUpperCase()];
    if (!entry) return Promise.reject(new Error('ENOENT: volume missing'));
    return Promise.resolve(entry);
  };
const ladder = (
  statfs: StatFsPort,
  overrides?: Partial<Parameters<typeof selectWorkspaceRoot>[0]>
) =>
  selectWorkspaceRoot({
    dataRoot: DATA_ROOT,
    platform: 'win32',
    statfs,
    thresholdBytes: WORKSPACE_MIN_FREE_DEFAULT_BYTES,
    systemDrive: 'C:',
    ...overrides
  });

describe('default workspace root ladder', () => {
  it('a configured root always wins, even with a healthy D:', async () => {
    const resolution = await ladder(statFsFrom({ 'D:\\': volume(400 * GIB) }), {
      configuredRoot: 'E:\\custom-root'
    });
    expect(resolution.source).toBe('configured-root');
    expect(resolution.root).toBe('E:\\custom-root');
    expect(resolution.thresholdBytes).toBe(WORKSPACE_MIN_FREE_DEFAULT_BYTES);
  });

  it('prefers D: once it has the threshold headroom', async () => {
    const resolution = await ladder(
      statFsFrom({ 'D:\\': volume(16 * GIB), 'E:\\': volume(900 * GIB) })
    );
    expect(resolution.source).toBe('d-drive');
    expect(resolution.root).toBe(`D:\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(resolution.freeBytes).toBe(16 * GIB);
  });

  it('falls to the largest other volume when D: is below threshold (D competes again)', async () => {
    const resolution = await ladder(
      statFsFrom({ 'D:\\': volume(4 * GIB), 'E:\\': volume(900 * GIB), 'F:\\': volume(40 * GIB) })
    );
    expect(resolution.source).toBe('largest-drive');
    expect(resolution.root).toBe(`E:\\${WORKSPACE_ROOT_DIR_NAME}`);
  });

  it('a missing D: degrades to the largest probed volume without throwing', async () => {
    const resolution = await ladder(statFsFrom({ 'E:\\': volume(120 * GIB) }));
    expect(resolution.source).toBe('largest-drive');
    expect(resolution.root).toBe(`E:\\${WORKSPACE_ROOT_DIR_NAME}`);
  });

  it('excludes the system drive from L2 even when it is the largest', async () => {
    const resolution = await ladder(
      statFsFrom({ 'C:\\': volume(500 * GIB), 'E:\\': volume(30 * GIB) }),
      { systemDrive: 'C:' }
    );
    expect(resolution.root).toBe(`E:\\${WORKSPACE_ROOT_DIR_NAME}`);
  });

  it('every probe failing lands on the data-root fallback', async () => {
    const resolution = await ladder(statFsFrom({}));
    expect(resolution.source).toBe('data-root-fallback');
    expect(resolution.root).toBe(`C:\\Users\\u\\.keeco\\${WORKSPACE_FALLBACK_DIR_NAME}`);
    expect(resolution.freeBytes).toBeNull();
  });

  it('non-Windows hosts skip the drive ladder entirely', async () => {
    const resolution = await ladder(statFsFrom({}), { platform: 'linux' });
    expect(resolution.source).toBe('data-root-fallback');
  });

  it('non-Windows hosts still honor a configured root', async () => {
    const resolution = await ladder(statFsFrom({}), {
      platform: 'darwin',
      configuredRoot: '/Volumes/work'
    });
    // resolve() normalizes through the runner OS; the pass-through is the contract.
    expect(resolution.source).toBe('configured-root');
    expect(resolution.root.endsWith('work')).toBe(true);
  });

  it('ties below the threshold keep the first candidate in letter order', async () => {
    const resolution = await ladder(
      statFsFrom({ 'D:\\': volume(4 * GIB), 'E:\\': volume(4 * GIB) })
    );
    expect(resolution.source).toBe('largest-drive');
    expect(resolution.root).toBe(`D:\\${WORKSPACE_ROOT_DIR_NAME}`);
  });
});

describe('resolveWorkspaceMinFreeBytes', () => {
  it('defaults to 8 GiB', () => {
    expect(resolveWorkspaceMinFreeBytes()).toBe(8 * GIB);
  });
  it('accepts a configured value above the floor', () => {
    expect(resolveWorkspaceMinFreeBytes(16 * GIB)).toBe(16 * GIB);
  });
  it('clamps below the 1 GiB disk-policy floor instead of admitting it', () => {
    expect(resolveWorkspaceMinFreeBytes(512 * 1024 * 1024)).toBe(GIB);
  });
  it('rejects nonsense instead of clamping silently', () => {
    expect(() => resolveWorkspaceMinFreeBytes(0)).toThrow(TypeError);
    expect(() => resolveWorkspaceMinFreeBytes(-1)).toThrow(TypeError);
    expect(() => resolveWorkspaceMinFreeBytes(1.5)).toThrow(TypeError);
  });
});

describe('projectWorkspaceFolderSlug', () => {
  it('keeps letters, digits, dash and dot, collapses runs', () => {
    expect(projectWorkspaceFolderSlug('  我的  项目!! v2  ')).toBe('我的-项目-v2');
    expect(projectWorkspaceFolderSlug('api///client')).toBe('api-client');
    expect(projectWorkspaceFolderSlug('a__b')).toBe('a-b');
  });
  it('strips leading disallowed characters and trailing dots/spaces', () => {
    expect(projectWorkspaceFolderSlug('...hidden')).toBe('hidden');
    expect(projectWorkspaceFolderSlug('name.')).toBe('name');
    expect(projectWorkspaceFolderSlug(' . name ')).toBe('name');
  });
  it('renames Windows reserved device names', () => {
    expect(projectWorkspaceFolderSlug('CON')).toBe('CON-project');
    expect(projectWorkspaceFolderSlug('com4')).toBe('com4-project');
  });
  it('falls back to project when nothing survives', () => {
    expect(projectWorkspaceFolderSlug('///')).toBe('project');
    expect(projectWorkspaceFolderSlug('')).toBe('project');
    expect(projectWorkspaceFolderSlug('...')).toBe('project');
  });
  it('caps at 100 characters without a trailing dot', () => {
    const long = 'w'.repeat(120);
    const slug = projectWorkspaceFolderSlug(long);
    expect(slug.length).toBe(100);
    expect(slug.endsWith('.')).toBe(false);
  });
});

describe('workspace folder name gate (client-supplied bytes)', () => {
  // The create endpoint re-validates the (possibly edited) name with the same
  // schema as repository clones — these are the escape/reserved cases.
  const accepted = (value: string) => repositoryCloneDirectorySchema.safeParse(value).success;
  it('rejects traversal segments and separators', () => {
    expect(accepted('..')).toBe(false);
    expect(accepted('a/b')).toBe(false);
    expect(accepted('a\\b')).toBe(false);
    expect(accepted('.')).toBe(false);
  });
  it('rejects Windows reserved device names and trailing dots', () => {
    expect(accepted('aux')).toBe(false);
    expect(accepted('nul')).toBe(false);
    expect(accepted('com1')).toBe(false);
    expect(accepted('lpt3')).toBe(false);
    expect(accepted('x.')).toBe(false);
  });
  it('trims surrounding whitespace instead of creating a padded folder', () => {
    expect(repositoryCloneDirectorySchema.parse('x ')).toBe('x');
  });
  it('accepts ordinary project folder names', () => {
    expect(accepted('my-project')).toBe(true);
    expect(accepted('项目工作区_01')).toBe(true);
  });
});
