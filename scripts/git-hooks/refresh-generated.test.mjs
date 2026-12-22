import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { refreshGenerated } from './refresh-generated.mjs';

const bundle = 'packages/plugins/src/composition/host-bundles.generated.ts';
const manifest = 'release-manifest.json';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'keeco-commit-receipts-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (file) => join(root, file);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const write = (file, content) => {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), content);
  };
  const stageBaseline = () => {
    git('add', '.');
    git(
      '-c',
      'core.hooksPath=.git/hooks',
      '-c',
      'user.name=KeeCo test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'fixture'
    );
  };
  git('init', '--quiet');
  write('.gitignore', 'node_modules/\n');
  return { root, path, git, write, stageBaseline };
}

test('non-bundle source commits skip generation and never create a source receipt', (t) => {
  const f = fixture(t);
  f.write(
    'package.json',
    JSON.stringify({ type: 'module', scripts: { 'bundles:build': 'exit 1' } })
  );
  f.write('src/entry.ts', 'original\n');
  f.write('src/deleted.ts', 'delete me\n');
  f.stageBaseline();
  f.write('src/entry.ts', 'staged\n');
  f.git('add', 'src/entry.ts');
  f.git('rm', 'src/deleted.ts');
  f.write('src/entry.ts', 'staged\nunstaged\n');
  f.write('src/untracked.ts', 'untracked\n');

  refreshGenerated(f.root);

  assert.equal(existsSync(f.path(manifest)), false);
  assert.equal(f.git('ls-files', '--', manifest), '');
  assert.equal(readFileSync(f.path('src/entry.ts'), 'utf8'), 'staged\nunstaged\n');
});

test('the bundle generator resolves staged workspace dependencies, omits deletions and untracked files, and preserves dirty working-tree bundle edits', (t) => {
  const f = fixture(t);
  f.write(
    'package.json',
    JSON.stringify({
      type: 'module',
      scripts: { 'bundles:build': 'node scripts/test-bundle.mjs' }
    })
  );
  f.write(
    'package-lock.json',
    JSON.stringify({
      packages: {
        '': {},
        'node_modules/@keeco/fixture': { resolved: 'packages/fixture', link: true },
        'packages/fixture': {}
      }
    })
  );
  f.write(
    'scripts/test-bundle.mjs',
    `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import text from '@keeco/fixture';
    const deleted = existsSync('packages/plugins/src/deleted.txt') ? 'deleted-present\\n' : '';
    const untracked = existsSync('packages/plugins/src/untracked.txt') ? 'untracked-present\\n' : '';
    writeFileSync(${JSON.stringify(bundle)}, text +
      readFileSync('packages/plugins/src/file.txt', 'utf8') + deleted + untracked);
  `
  );
  f.write(
    'packages/fixture/package.json',
    JSON.stringify({
      name: '@keeco/fixture',
      type: 'module',
      exports: './index.mjs'
    })
  );
  f.write('packages/fixture/index.mjs', 'export default "staged workspace\\n";\n');
  f.write(bundle, 'old bundle\n');
  f.write('packages/plugins/src/file.txt', 'original\n');
  f.write('packages/plugins/src/deleted.txt', 'delete me\n');
  f.stageBaseline();

  f.write('packages/plugins/src/file.txt', 'staged plugin\n');
  f.git('add', 'packages/plugins/src/file.txt');
  f.git('rm', 'packages/plugins/src/deleted.txt');
  f.write('packages/plugins/src/file.txt', 'unstaged plugin\n');
  f.write('packages/plugins/src/untracked.txt', 'untracked\n');
  f.write('packages/fixture/index.mjs', 'export default "unstaged workspace\\n";\n');
  mkdirSync(f.path('node_modules/@keeco'), { recursive: true });
  symlinkSync(
    f.path('packages/fixture'),
    f.path('node_modules/@keeco/fixture'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  // A plain file entry forces a file symlink. Machines without the Windows
  // symlink privilege reject it with EPERM; the hook must fall back to a copy.
  f.write('node_modules/dependency-notice.txt', 'plain file entry\n');

  refreshGenerated(f.root);

  const expected = 'staged workspace\nstaged plugin\n';
  assert.equal(f.git('show', ':' + bundle), expected);
  assert.equal(readFileSync(f.path(bundle), 'utf8'), expected);
  assert.equal(existsSync(f.path(manifest)), false);
  assert.equal(f.git('ls-files', '--', manifest), '');

  f.write(bundle, 'unrelated local bundle edit\n');
  f.write('packages/plugins/src/file.txt', 'second staged plugin\n');
  f.git('add', 'packages/plugins/src/file.txt');
  refreshGenerated(f.root);
  assert.equal(f.git('show', ':' + bundle), 'staged workspace\nsecond staged plugin\n');
  assert.equal(readFileSync(f.path(bundle), 'utf8'), 'unrelated local bundle edit\n');
});
