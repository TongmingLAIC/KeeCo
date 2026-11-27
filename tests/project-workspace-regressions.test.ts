import { ProjectError, type ProjectGitIndexPort } from '@keeco/plugins/sessions';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectWorkspaceManager,
  ProjectSandboxError,
  type WorkspaceSyncReport,
  type CommandOutcome,
  type WorkspaceSession
} from '@keeco/execution-plane';

const exec = promisify(execFile);
const actor = { tenantId: 'tenant', userId: 'owner' };
const roots: string[] = [];
async function temporary() {
  const root = await mkdtemp(path.join(tmpdir(), 'keeco-workspace-review-'));
  roots.push(root);
  const tree = path.join(root, 'tree');
  await mkdir(tree);
  return { root, tree };
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

type Internals = {
  trackedWorkspacePaths(directory: string): Promise<string[]>;
  recoverInterruptedWorkspace(directory: string): Promise<void>;
  files: {
    aliveVersions: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    store: ReturnType<typeof vi.fn>;
    snapshotForWorkspace: ReturnType<typeof vi.fn>;
    syncWorkspaceDirectory: ReturnType<typeof vi.fn>;
  };
  syncback(
    actor: unknown,
    id: string,
    root: string,
    manifest: Record<
      string,
      | { version: number; digest: string }
      | { kind: 'directory'; path: string; id: string; revision: number }
    >
  ): Promise<WorkspaceSyncReport>;
  materialize(actor: unknown, id: string, root: string): Promise<unknown>;
  verifyMaterializedFiles(
    directory: string,
    temporaryRoot: string,
    files: unknown[]
  ): Promise<void>;
};
function fixture(tree: string, versions = new Map([['source.txt', 1]])) {
  const manager = ProjectWorkspaceManager.forPostgres({} as Pool, { directory: tree });
  const internal = manager as unknown as Internals;
  // Container visibility is covered by the real Git acceptance; these tests
  // isolate manifest/CAS semantics without needing a Docker-shared directory.
  vi.spyOn(internal, 'verifyMaterializedFiles').mockResolvedValue();
  vi.spyOn(internal, 'trackedWorkspacePaths').mockResolvedValue([]);
  internal.files = {
    aliveVersions: vi.fn().mockResolvedValue(versions),
    remove: vi.fn(),
    store: vi.fn().mockResolvedValue({ version: 1 }),
    snapshotForWorkspace: vi.fn().mockResolvedValue({ files: [], directories: [] }),
    syncWorkspaceDirectory: vi
      .fn()
      .mockImplementation(async (actor, project, input) =>
        input.remove
          ? null
          : (input.expected ?? { path: input.path, id: `directory:${input.path}`, revision: 1 })
      )
  };
  return { manager, internal };
}

describe('workspace review regressions', () => {
  it.each([new Error('broken Git index'), new ProjectSandboxError('runtime image unavailable')])(
    'keeps interrupted results reviewable when Git tracking cannot be read: %s',
    async (error) => {
      const { tree } = await temporary();
      const { internal } = fixture(tree);
      await writeFile(`${tree}.execution.json`, '{}');
      await mkdir(path.join(tree, 'build'));
      await writeFile(path.join(tree, 'build/output.txt'), 'preserve output');
      vi.mocked(internal.trackedWorkspacePaths).mockRejectedValue(error);
      await internal.recoverInterruptedWorkspace(tree);
      const pending = JSON.parse(await readFile(`${tree}.recovery.json`, 'utf8'));
      expect(pending).toEqual([
        { path: 'build', reason: '执行中断且无法核验 Git 跟踪文件，请核对保留内容' }
      ]);
      expect(await readFile(path.join(tree, 'build/output.txt'), 'utf8')).toBe('preserve output');
    }
  );

  it('materializes and synchronizes managed files in generated-content directories while leaving unmanaged siblings alone', async () => {
    const { tree } = await temporary();
    await mkdir(path.join(tree, '.git'));
    const { internal } = fixture(
      tree,
      new Map([
        ['.vscode/settings.json', 1],
        ['build/recipe.sh', 1]
      ])
    );
    internal.files.snapshotForWorkspace.mockResolvedValue({
      files: [
        { path: '.vscode/settings.json', content: Buffer.from('project settings'), version: 1 },
        { path: 'build/recipe.sh', content: Buffer.from('project recipe'), version: 1 }
      ],
      directories: ['.vscode', 'build', 'build/empty'].map((path) => ({
        path,
        id: `directory:${path}`,
        revision: 1
      }))
    });
    const manifest = (await internal.materialize(actor, 'project', tree)) as Parameters<
      Internals['syncback']
    >[3];
    expect(await readFile(path.join(tree, '.vscode/settings.json'), 'utf8')).toBe(
      'project settings'
    );
    expect(await readFile(path.join(tree, 'build/recipe.sh'), 'utf8')).toBe('project recipe');
    await writeFile(path.join(tree, '.vscode/settings.json'), 'updated by command');
    await writeFile(path.join(tree, '.vscode/generated.json'), 'unmanaged');
    await writeFile(path.join(tree, 'build/cache.bin'), 'unmanaged');
    await rm(path.join(tree, 'build/recipe.sh'));
    await rm(path.join(tree, 'build/empty'), { recursive: true });
    await mkdir(path.join(tree, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(tree, 'node_modules/pkg/generated.js'), 'unmanaged');
    const result = await internal.syncback(actor, 'project', tree, manifest);
    expect(result.changed).toEqual(['.vscode/settings.json']);
    expect(result.removed).toEqual(['build/recipe.sh']);
    expect(result.removedDirectories).toEqual(['build/empty']);
    expect(result.created).toEqual([]);
    expect(internal.files.store).toHaveBeenCalledTimes(1);
    expect(internal.files.store.mock.calls[0]![2].content.toString()).toBe('updated by command');
    expect(await readFile(path.join(tree, 'build/cache.bin'), 'utf8')).toBe('unmanaged');
    expect(await readFile(path.join(tree, '.vscode/generated.json'), 'utf8')).toBe('unmanaged');
  });

  it('applies Git command limits after global options used by repository readers', async () => {
    const { tree } = await temporary();
    await mkdir(path.join(tree, '.git'));
    await writeFile(path.join(tree, '.git', 'config'), '');
    const manager = ProjectWorkspaceManager.forPostgres({} as Pool, { directory: tree });
    const runCommand = vi.fn<WorkspaceSession['runCommand']>().mockImplementation(async (argv) => ({
      argv,
      exitCode: 0,
      signal: null,
      timedOut: false,
      canceled: false,
      durationMs: 0,
      stdout: { text: '', totalBytes: 0, truncated: false },
      stderr: { text: '', totalBytes: 0, truncated: false }
    }));
    const source = await (
      manager as unknown as { gitPort(session: WorkspaceSession): Promise<ProjectGitIndexPort> }
    ).gitPort({ directory: tree, lastCommand: null, runCommand });
    await source.run([
      '--no-replace-objects',
      '-c',
      'rerere.enabled=false',
      'merge',
      '--ff-only',
      'HEAD'
    ]);
    expect(runCommand.mock.lastCall?.[1]).toMatchObject({ timeoutMs: 60_000, record: true });
    await source.run([
      '--no-replace-objects',
      '--literal-pathspecs',
      '-c',
      'core.quotePath=false',
      'cat-file',
      '-p',
      'HEAD'
    ]);
    expect(runCommand.mock.lastCall?.[1]).toMatchObject({ outputBytes: 1_048_577, record: false });
    await source.run(['--no-replace-objects', '--attr-source=HEAD', 'diff', 'HEAD^', 'HEAD']);
    expect(runCommand.mock.lastCall?.[1]).toMatchObject({
      outputBytes: 1_048_577,
      timeoutMs: 30_000
    });
  });

  it('materializes and removes empty directories without recursively discarding unknown contents', async () => {
    const { tree } = await temporary();
    await mkdir(path.join(tree, '.git'));
    const { internal } = fixture(tree);
    internal.files.snapshotForWorkspace.mockResolvedValue({
      files: [],
      directories: [
        { path: 'empty', id: 'empty', revision: 1 },
        { path: 'empty/nested', id: 'nested', revision: 1 }
      ]
    });
    const snapshot = await internal.materialize(actor, 'project', tree);
    expect(snapshot).toMatchObject({ 'empty/nested': { kind: 'directory', id: 'nested' } });
    await writeFile(path.join(tree, 'empty/nested/unsynchronized.txt'), 'keep');
    internal.files.snapshotForWorkspace.mockResolvedValue({ files: [], directories: [] });
    await expect(internal.materialize(actor, 'project', tree)).rejects.toMatchObject({
      code: 'project_conflict'
    });
    expect(await readFile(path.join(tree, 'empty/nested/unsynchronized.txt'), 'utf8')).toBe('keep');
    await rm(path.join(tree, 'empty/nested/unsynchronized.txt'));
    expect(await internal.materialize(actor, 'project', tree)).toEqual({});
  });

  it('blocks writes beneath a directory changed during execution', async () => {
    const { tree } = await temporary();
    await mkdir(path.join(tree, 'old/new'), { recursive: true });
    await writeFile(path.join(tree, 'old/new/output.txt'), 'process');
    const { internal } = fixture(tree, new Map());
    internal.files.syncWorkspaceDirectory.mockRejectedValue(
      new ProjectError('project_file_version_conflict', 'changed')
    );
    const report = await internal.syncback(actor, 'project', tree, {
      old: { kind: 'directory', path: 'old', id: 'old', revision: 1 }
    });
    expect(report.conflicts).toEqual([{ path: 'old', reason: 'database_moved' }]);
    expect(internal.files.store).not.toHaveBeenCalled();
    expect(internal.files.syncWorkspaceDirectory).toHaveBeenCalledTimes(1);
  });

  it('counts empty directories toward the scan limit and never infers deletion when truncated', async () => {
    const { tree } = await temporary();
    for (let i = 0; i < 5001; i++) await mkdir(path.join(tree, `d${i}`));
    const { internal } = fixture(tree);
    const report = await internal.syncback(actor, 'project', tree, {
      absent: { kind: 'directory', path: 'absent', id: 'absent', revision: 1 }
    });
    expect(report.scanTruncated).toBe(true);
    expect(internal.files.syncWorkspaceDirectory.mock.calls.some((call) => call[2].remove)).toBe(
      false
    );
    expect(internal.files.remove).not.toHaveBeenCalled();
  });

  it('does not publish the manifest when the sandbox cannot read the saved snapshot', async () => {
    const { tree } = await temporary();
    await mkdir(path.join(tree, '.git'));
    const previous = { 'source.txt': { version: 1, digest: 'previous' } };
    await writeFile(`${tree}.manifest.json`, JSON.stringify(previous));
    const { internal } = fixture(tree);
    internal.files.snapshotForWorkspace.mockResolvedValue({
      files: [{ path: 'source.txt', content: Buffer.from('saved'), version: 2 }],
      directories: []
    });
    vi.mocked(internal.verifyMaterializedFiles).mockRejectedValueOnce(new Error('mount mismatch'));
    await expect(internal.materialize(actor, 'project', tree)).rejects.toThrow('mount mismatch');
    expect(JSON.parse(await readFile(`${tree}.manifest.json`, 'utf8'))).toEqual(previous);
    await internal.materialize(actor, 'project', tree);
    expect(internal.verifyMaterializedFiles).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await readFile(`${tree}.manifest.json`, 'utf8'))['source.txt'].version).toBe(
      2
    );
  });

  it('does not infer deletions from a truncated directory walk', async () => {
    const { tree } = await temporary();
    for (let i = 0; i < 5001; i++)
      await writeFile(path.join(tree, `f${String(i).padStart(5, '0')}`), '');
    await writeFile(path.join(tree, 'zz-source.txt'), 'keep');
    const { internal } = fixture(tree, new Map([['zz-source.txt', 1]]));
    const report = await internal.syncback(actor, 'project', tree, {
      'zz-source.txt': { version: 1, digest: 'old' }
    });
    expect(report.scanTruncated).toBe(true);
    expect(internal.files.remove).not.toHaveBeenCalled();
    expect(await readFile(path.join(tree, 'zz-source.txt'), 'utf8')).toBe('keep');
  });

  it('conflicts instead of deleting a concurrent database edit', async () => {
    const { tree } = await temporary();
    const { internal } = fixture(tree, new Map([['source.txt', 2]]));
    const report = await internal.syncback(actor, 'project', tree, {
      'source.txt': { version: 1, digest: 'old' }
    });
    expect(report.conflicts).toEqual([
      { path: 'source.txt', reason: 'database_moved', databaseVersion: 2 }
    ]);
    expect(internal.files.remove).not.toHaveBeenCalled();
  });

  it('does not resurrect a concurrently deleted database file', async () => {
    const { tree } = await temporary();
    await writeFile(path.join(tree, 'source.txt'), 'modified');
    const { internal } = fixture(tree, new Map());
    const report = await internal.syncback(actor, 'project', tree, {
      'source.txt': { version: 1, digest: 'old' }
    });
    expect(report.conflicts).toEqual([{ path: 'source.txt', reason: 'database_moved' }]);
    expect(internal.files.store).not.toHaveBeenCalled();
  });

  it('migrates legacy tracked paths without trusting command-writable versions', async () => {
    const { tree } = await temporary();
    await mkdir(path.join(tree, '.keeco'));
    await mkdir(path.join(tree, '.git')); // no bootstrap needed for this migration check
    await writeFile(
      path.join(tree, '.keeco', 'manifest.json'),
      JSON.stringify({
        'source.txt': { version: 999, digest: 'forged' },
        'deleted.txt': { version: 1, digest: 'old' }
      })
    );
    await writeFile(path.join(tree, 'deleted.txt'), 'must not be resurrected');
    const { internal } = fixture(tree);
    internal.files.snapshotForWorkspace.mockResolvedValue({
      files: [{ path: 'source.txt', content: Buffer.from('database'), version: 2 }],
      directories: []
    });
    const migrated = await internal.materialize(actor, 'project', tree);
    expect(migrated).toMatchObject({ 'source.txt': { version: 2 } });
    await expect(readFile(path.join(tree, 'deleted.txt'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    expect(JSON.parse(await readFile(`${tree}.manifest.json`, 'utf8'))).toEqual(migrated);
  });

  it('refuses process-created links on materialization and never treats them as deletion', async () => {
    const { root, tree } = await temporary();
    await writeFile(path.join(root, 'outside'), 'canary');
    await symlink(path.join(root, 'outside'), path.join(tree, 'source.txt'));
    const { internal } = fixture(tree);
    internal.files.snapshotForWorkspace.mockResolvedValue({
      files: [{ path: 'source.txt', content: Buffer.from('overwrite'), version: 1 }],
      directories: []
    });
    await expect(internal.materialize(actor, 'project', tree)).rejects.toThrow('unsafe_path');
    expect(await readFile(path.join(root, 'outside'), 'utf8')).toBe('canary');
    await internal.syncback(actor, 'project', tree, {
      'source.txt': { version: 1, digest: 'old' }
    });
    expect(internal.files.remove).not.toHaveBeenCalled();
  });

  it('commits only literal requested paths and preserves unrelated staging', async () => {
    const { tree } = await temporary();
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test'
    };
    const git = (...args: string[]) => exec('git', args, { cwd: tree, env }).then((r) => r.stdout);
    await git('init', '-q');
    for (const name of ['a.txt', 'b.txt', '*.txt']) await writeFile(path.join(tree, name), 'base');
    await git('add', '-A');
    await git('commit', '-qm', 'base');
    for (const name of ['a.txt', 'b.txt', '*.txt'])
      await writeFile(path.join(tree, name), 'changed');
    await git('add', 'b.txt');
    const manager = ProjectWorkspaceManager.forPostgres(
      { query: async () => ({ rows: [] }) } as unknown as Pool,
      { directory: tree }
    );
    const segment = (text: string) => ({
      text,
      totalBytes: Buffer.byteLength(text),
      truncated: false
    });
    vi.spyOn(manager, 'withWorkspace').mockImplementation(async (_actor, _id, work) => {
      const value = await work({
        directory: tree,
        lastCommand: null,
        runCommand: async (argv: string[]) => {
          const { stdout, stderr } = await exec(argv[0]!, argv.slice(1), { cwd: tree, env });
          return {
            argv,
            exitCode: 0,
            signal: null,
            timedOut: false,
            canceled: false,
            durationMs: 0,
            stdout: segment(stdout),
            stderr: segment(stderr)
          } satisfies CommandOutcome;
        }
      } satisfies WorkspaceSession);
      return {
        value,
        sync: {
          changed: [],
          created: [],
          removed: [],
          conflicts: [],
          rejected: []
        } as unknown as WorkspaceSyncReport
      };
    });
    await manager.gitCommit(actor, 'project', { message: 'literal', paths: ['*.txt'] });
    expect((await git('show', '--pretty=format:', '--name-only', 'HEAD')).trim()).toBe('*.txt');
    expect((await git('diff', '--cached', '--name-only')).trim()).toBe('b.txt');
    expect((await git('diff', '--name-only')).trim()).toBe('a.txt');
  });
});
