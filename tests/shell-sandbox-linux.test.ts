import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bubblewrapArguments,
  hasBubblewrap
} from '../packages/execution-plane/src/shell-sandbox-linux.js';
import type { ExecutionGrant } from '../packages/plugins/src/modules/execution.js';

const protectedNames = Object.freeze([
  '[.]env([.][^/]*)?',
  '[.]npmrc',
  '[.]ssh',
  'credentials([.][^/]*)?'
]);

const tempDirs: string[] = [];

async function makeWorkspace() {
  const base = await mkdtemp(join(tmpdir(), 'keeco-bwrap-linux-'));
  tempDirs.push(base);
  const root = join(base, 'root');
  const scratch = join(base, 'scratch');
  const owner = join(base, 'owner');
  await mkdir(root, { recursive: true });
  await mkdir(scratch, { recursive: true });
  await mkdir(owner, { recursive: true });
  return { base, root, scratch, owner };
}

function makeGrant(root: string, overrides: Partial<ExecutionGrant> = {}): ExecutionGrant {
  return {
    root,
    directories: [],
    toolchains: [],
    protectedNames,
    repositoryMetadata: 'protected',
    httpsHosts: [],
    limits: { processes: 64, memoryBytes: 1024 * 1024 * 1024, niceness: 10 },
    ...overrides
  };
}

function roBindTargets(args: readonly string[]): Array<{ source: string; target: string }> {
  const pairs: Array<{ source: string; target: string }> = [];
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === '--ro-bind') {
      pairs.push({ source: args[i + 1]!, target: args[i + 2]! });
    }
  }
  return pairs;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await chmod(join(dir, 'owner', 'denied', 'file'), 0o600).catch(() => {});
    await chmod(join(dir, 'owner', 'denied', 'directory'), 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

describe('bubblewrapArguments protected bind mounts', () => {
  it('masks a worktree .git regular file with denied/file instead of denied/directory', async () => {
    const { root, scratch, owner } = await makeWorkspace();
    const gitFile = join(root, '.git');
    await writeFile(gitFile, 'gitdir: /repo/.git/worktrees/wt\n');

    const sandbox = await bubblewrapArguments({
      grant: makeGrant(root),
      scratch,
      owner,
      node: process.execPath,
      cwd: root,
      argv: ['/bin/true'],
      proxyPort: undefined,
      env: {}
    });

    const binds = roBindTargets(sandbox.args);
    expect(binds).toContainEqual({
      source: join(owner, 'denied', 'file'),
      target: gitFile
    });
    expect(binds).not.toContainEqual({
      source: join(owner, 'denied', 'directory'),
      target: gitFile
    });
  });

  it('resolves symlinked protected entries to target type and skips dangling or out-of-sandbox links', async () => {
    const { base, root, scratch, owner } = await makeWorkspace();
    const extraDir = join(root, 'sub');
    await mkdir(extraDir, { recursive: true });
    await mkdir(join(root, 'real-ssh'));
    await writeFile(join(root, 'real-ssh', 'id_rsa'), 'PRIVATE');
    await writeFile(join(root, 'shared-secret'), 'SECRET=1\n');
    await writeFile(join(extraDir, '.env'), 'NESTED=1\n');

    const outsideSecret = join(base, 'outside-secret.json');
    await writeFile(outsideSecret, '{"token":"outside"}');

    const symlinkDir = join(root, '.ssh');
    const symlinkFile = join(root, '.env');
    const danglingLink = join(root, '.npmrc');
    const outsideLink = join(root, 'credentials.json');
    await symlink('real-ssh', symlinkDir);
    await symlink('shared-secret', symlinkFile);
    await symlink('/nonexistent/keeco-missing-npmrc', danglingLink);
    await symlink(outsideSecret, outsideLink);

    const sandbox = await bubblewrapArguments({
      grant: makeGrant(root, {
        directories: [{ path: extraDir, access: 'read' }]
      }),
      scratch,
      owner,
      node: process.execPath,
      cwd: root,
      argv: ['/bin/true'],
      proxyPort: undefined,
      env: {}
    });

    const binds = roBindTargets(sandbox.args);
    expect(binds).toContainEqual({
      source: join(owner, 'denied', 'directory'),
      target: symlinkDir
    });
    expect(binds).toContainEqual({
      source: join(owner, 'denied', 'file'),
      target: symlinkFile
    });
    expect(binds.some((b) => b.target === danglingLink)).toBe(false);
    expect(binds.some((b) => b.target === outsideLink)).toBe(false);
    expect(binds.filter((b) => b.target === join(extraDir, '.env'))).toHaveLength(1);
  });

  describe.skipIf(process.platform !== 'linux' || !hasBubblewrap())(
    'real bubblewrap execution',
    () => {
      it('runs commands in a worktree with symlinked, dangling, and out-of-sandbox protected entries while denying reads', async () => {
        const { base, root, scratch, owner } = await makeWorkspace();
        await writeFile(join(root, '.git'), 'gitdir: /repo/.git/worktrees/wt\n');
        await writeFile(join(root, 'hello.txt'), 'ok');
        await mkdir(join(root, 'real-ssh'));
        await writeFile(join(root, 'real-ssh', 'id_rsa'), 'PRIVATE');
        await writeFile(join(root, 'shared-secret'), 'SECRET=1\n');
        const outsideSecret = join(base, 'outside-secret.json');
        await writeFile(outsideSecret, '{"token":"outside"}');

        await symlink('real-ssh', join(root, '.ssh'));
        await symlink('shared-secret', join(root, '.env'));
        await symlink('/nonexistent/keeco-missing-npmrc', join(root, '.npmrc'));
        await symlink(outsideSecret, join(root, 'credentials.json'));

        const sandbox = await bubblewrapArguments({
          grant: makeGrant(root),
          scratch,
          owner,
          node: process.execPath,
          cwd: root,
          argv: [
            '/bin/sh',
            '-c',
            [
              'printf "hello=%s\\n" "$(cat hello.txt)"',
              'cat .git >/dev/null 2>&1 && echo "git=LEAK" || echo "git=DENIED"',
              'cat .ssh/id_rsa >/dev/null 2>&1 && echo "ssh=LEAK" || echo "ssh=DENIED"',
              'cat .env >/dev/null 2>&1 && echo "env=LEAK" || echo "env=DENIED"',
              'cat .npmrc >/dev/null 2>&1 && echo "npmrc=LEAK" || echo "npmrc=DENIED"',
              'cat credentials.json >/dev/null 2>&1 && echo "creds=LEAK" || echo "creds=DENIED"'
            ].join('; ')
          ],
          proxyPort: undefined,
          env: { PATH: '/usr/bin:/bin', HOME: scratch, TMPDIR: scratch }
        });

        const result = spawnSync('/usr/bin/bwrap', sandbox.args, {
          cwd: root,
          env: sandbox.env,
          encoding: 'utf8',
          timeout: 5000
        });

        expect(result.status).toBe(0);
        expect(result.stdout.trim().split('\n')).toEqual([
          'hello=ok',
          'git=DENIED',
          'ssh=DENIED',
          'env=DENIED',
          'npmrc=DENIED',
          'creds=DENIED'
        ]);
      });
    }
  );
});
