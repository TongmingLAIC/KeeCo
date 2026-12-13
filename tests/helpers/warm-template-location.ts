import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Repo root regardless of the runner's cwd: this file lives at tests/helpers/.
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const TEMPLATE_PREFIX = 'keeco-warm-template-';
// Everything a cold boot installs comes from these paths.
const HOST_SOURCES = ['apps', 'packages', 'migrations', 'package-lock.json'];

let fingerprint: string | undefined;

/** Committed trees plus uncommitted edits of the host sources. Without git each process builds its own template. */
export function sourceFingerprint(): string {
  if (fingerprint) return fingerprint;
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: REPO_ROOT,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
  const hash = createHash('sha256');
  try {
    hash.update(git('rev-parse', ...HOST_SOURCES.map((path) => `HEAD:${path}`)));
    hash.update(git('diff', 'HEAD', '--', ...HOST_SOURCES));
    const untracked = git('ls-files', '--others', '--exclude-standard', '-z', '--', ...HOST_SOURCES)
      .toString()
      .split('\0')
      .filter(Boolean);
    for (const file of untracked) {
      const { size, mtimeMs } = statSync(resolve(REPO_ROOT, file));
      hash.update(`${file}\0${size}\0${mtimeMs}\0`);
    }
  } catch {
    hash.update(randomBytes(16));
  }
  return (fingerprint = hash.digest('hex').slice(0, 16));
}

// Under the repo's git-ignored `/.cache` so a template survives across separate
// `vitest` invocations; `os.tmpdir` would be rebuilt on every run.
export function templateRoot(name: string): string {
  return resolve(REPO_ROOT, '.cache', `${TEMPLATE_PREFIX}${name}-${sourceFingerprint()}`);
}
