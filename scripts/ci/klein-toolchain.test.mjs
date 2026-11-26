import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { root } from './common.mjs';
import { ensureToolchain, kleinLock } from './klein-toolchain.mjs';

const lock = { repository: 'https://github.com/example/mcpworkflow', commit: 'a'.repeat(40) };
const directory = (base) => join(base, lock.commit);

function temporary() {
  return mkdtempSync(join(tmpdir(), 'keeco-klein-toolchain-'));
}

test('the Klein lock pins an HTTPS repository and a full commit', () => {
  const pinned = kleinLock();
  assert.equal(pinned.repository, 'https://github.com/TongmingLAIC/MCPWorkflow');
  assert.match(pinned.commit, /^[a-f0-9]{40}$/);
});

test('without a token the toolchain is skipped and nothing runs', () => {
  const calls = [];
  assert.equal(
    ensureToolchain({
      directory: join(tmpdir(), 'unused'),
      lock,
      token: '',
      run: (...args) => calls.push(args)
    }),
    'skipped'
  );
  assert.deepEqual(calls, []);
});

test('a token clones the pinned commit, verifies it and installs both dependency trees', () => {
  const base = temporary();
  const calls = [];
  try {
    const run = (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd });
      if (file === 'git' && args.at(-1) === 'HEAD') return `${lock.commit}\n`;
      if (file === 'git' && args.includes('--porcelain')) return '';
      return '';
    };
    assert.equal(
      ensureToolchain({ directory: directory(base), lock, token: 'secret', run }),
      'ready'
    );
    const commands = calls.map(({ file, args }) => [
      file,
      ...args.filter((arg) => arg !== '-c' && !arg.includes('extraheader'))
    ]);
    assert.deepEqual(commands[0], [
      'git',
      'clone',
      '--quiet',
      '--no-checkout',
      `${lock.repository}.git`,
      directory(base)
    ]);
    assert.ok(commands.some((command) => command.includes('--detach')));
    assert.ok(commands.some((command) => command.includes('--porcelain')));
    // The credential only ever appears as a header, never in the remote URL.
    assert.ok(!JSON.stringify(calls).includes('secret'));
    assert.deepEqual(
      calls
        .filter(({ file }) => file === 'npm')
        .map(({ args, cwd }) => [args.join(' '), cwd === directory(base)]),
      [
        ['ci --ignore-scripts --no-audit --no-fund', true],
        ['ci --ignore-scripts --no-audit --no-fund', false]
      ]
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a failed command reports the upstream reason without the credential header', () => {
  const base = temporary();
  try {
    assert.throws(
      () =>
        ensureToolchain({
          directory: directory(base),
          lock,
          token: 'secret',
          run: () => {
            throw Object.assign(new Error('Command failed: git -c <header> clone'), {
              stderr: 'remote: Invalid username or password'
            });
          }
        }),
      (error) =>
        error.message ===
        `git clone --quiet --no-checkout ${lock.repository}.git ${directory(
          base
        )} failed: remote: Invalid username or password`
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the CLI skips with a notice and leaves the environment untouched without a token', () => {
  const base = temporary();
  try {
    const envFile = join(base, 'env');
    const result = spawnSync(process.execPath, ['scripts/ci/klein-toolchain.mjs'], {
      cwd: root,
      env: { ...process.env, KLEIN_UPSTREAM_TOKEN: '', GITHUB_ENV: envFile },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /::notice title=Klein toolchain skipped::/);
    assert.equal(existsSync(envFile), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
