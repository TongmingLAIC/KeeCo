import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const GENERATED = [
  'packages/config/src/evaluation-keys.generated.ts',
  'packages/agent-runtime/src/image-guidance.generated.ts',
  'packages/agent-runtime/src/domain/plan-evidence.generated.ts',
  'packages/agent-runtime/src/execution/goal-operations.generated.ts',
  'packages/plugins/src/composition/host-bundles.generated.ts',
  'packages/plugins/src/composition/resource-permissions.generated.ts'
];
const BUNDLE_INPUTS = [
  'packages/plugins/',
  'packages/contracts/',
  'packages/harness/',
  'packages/imports/',
  'packages/cordis-plugin-loader/',
  'packages/cordis-plugin-include/'
];
const BUNDLE_TOOLS = new Set([
  'package.json',
  'package-lock.json',
  '.prettierrc.json',
  'scripts/build-plugin-bundles.mjs',
  'scripts/plugin-capabilities.mjs',
  'scripts/reconcile-plugin-releases.mjs'
]);

function readIfPresent(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Reuse the installed dependencies and point workspace dependencies into the staged tree. */
function linkDependencies(root, snapshot) {
  const lock = JSON.parse(readFileSync(join(snapshot, 'package-lock.json'), 'utf8'));
  const packages = Object.entries(lock.packages);
  const workspaces = new Map(
    packages.filter(([, entry]) => entry.link).map(([path, entry]) => [path, entry.resolved])
  );
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  function copyLinks(directory) {
    const original = join(root, directory);
    if (!existsSync(original)) return;
    mkdirSync(join(snapshot, directory), { recursive: true });
    for (const entry of readdirSync(original, { withFileTypes: true })) {
      const path = join(original, entry.name);
      const key = relative(root, path).split(sep).join('/');
      if (entry.isDirectory() && entry.name.startsWith('@')) {
        copyLinks(key);
        continue;
      }
      const workspace = workspaces.get(key);
      const source = workspace ? join(snapshot, workspace) : path;
      if (!existsSync(source)) continue;
      const target = join(snapshot, key);
      if (statSync(source).isDirectory()) {
        // Junctions (and POSIX dir links) need no special privilege.
        symlinkSync(source, target, linkType);
      } else {
        try {
          symlinkSync(source, target, 'file');
        } catch (error) {
          // Windows machines without the symlink privilege reject file links
          // with EPERM; a plain copy gives the staged build the same content.
          if (error.code !== 'EPERM') throw error;
          copyFileSync(source, target);
        }
      }
    }
  }
  copyLinks('node_modules');
  for (const [directory] of packages) {
    if (
      directory &&
      !directory.split('/').includes('node_modules') &&
      existsSync(join(snapshot, directory))
    )
      copyLinks(join(directory, 'node_modules'));
  }
}

export function refreshGenerated(root = process.cwd()) {
  const git = (args, options = {}) =>
    execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024, ...options });
  const paths = git(['diff', '--cached', '--name-only', '--no-renames', '-z'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  if (paths.length === 0) return;
  const bundles = paths.some(
    (path) =>
      !GENERATED.includes(path) &&
      (BUNDLE_TOOLS.has(path) || BUNDLE_INPUTS.some((prefix) => path.startsWith(prefix)))
  );
  if (!bundles) return;

  const originalIndex = git(['write-tree']).toString('utf8').trim();
  const snapshot = mkdtempSync(join(tmpdir(), 'keeco-staged-receipts-'));
  try {
    git([
      '-c',
      'core.autocrlf=false',
      'checkout-index',
      '--all',
      '--ignore-skip-worktree-bits',
      '--prefix=' + snapshot + sep
    ]);
    linkDependencies(root, snapshot);
    if (process.platform === 'win32')
      execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm run bundles:build'], {
        cwd: snapshot,
        stdio: 'inherit'
      });
    else execFileSync('npm', ['run', 'bundles:build'], { cwd: snapshot, stdio: 'inherit' });
    if (git(['write-tree']).toString('utf8').trim() !== originalIndex)
      throw new Error(
        'The staging area changed while generating KeeCo receipts. Retry the commit.'
      );

    const statuses = new Set(
      git(['diff', '--name-only', '--no-renames', '-z', '--', ...GENERATED])
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
    );
    const updates = [];
    const cleanOutputs = [];
    for (const file of GENERATED) {
      const content = readIfPresent(join(snapshot, file));
      if (!content) continue;
      const hash = git(['hash-object', '-w', '--stdin'], { input: content })
        .toString('utf8')
        .trim();
      updates.push(`100644 ${hash}\t${file}\0`);
      const path = join(root, file);
      const tracked = git(['ls-files', '--', file]).length > 0;
      if (!statuses.has(file) && (tracked || !existsSync(path)))
        cleanOutputs.push({ path, content });
    }
    if (updates.length > 0)
      git(['update-index', '-z', '--index-info'], { input: updates.join('') });
    for (const { path, content } of cleanOutputs) writeFileSync(path, content);
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  refreshGenerated();
