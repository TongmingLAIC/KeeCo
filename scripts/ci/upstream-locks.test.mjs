import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, root } from './common.mjs';
import { checkUpstreamLocks, pinnedLockDigests } from '../check-upstream-locks.mjs';

const appweaveModule = 'packages/plugins/src/modules/appweave';
const kleinModule = 'packages/plugins/src/modules/klein';

/** A minimal tree shaped like the real one; both lock digests are recomputed for its pins. */
function fixture({ extraPatches = [] } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'upstream-locks-'));
  const appweaveLock = {
    archive: { file: 'appweave/upstream.tar.gz', sha256: digest('sealed') },
    patches: ['patches/one.patch', ...extraPatches]
  };
  mkdirSync(join(base, appweaveModule, 'patches'), { recursive: true });
  mkdirSync(join(base, kleinModule, 'compiler'), { recursive: true });
  mkdirSync(join(base, 'vendor/appweave'), { recursive: true });
  writeFileSync(join(base, appweaveModule, 'upstream.lock.json'), JSON.stringify(appweaveLock));
  writeFileSync(
    join(base, kleinModule, 'compiler/upstream.lock.json'),
    JSON.stringify({ runtimeFiles: {} })
  );
  writeFileSync(join(base, 'vendor/appweave/upstream.tar.gz'), 'sealed');
  writeFileSync(join(base, appweaveModule, 'patches/one.patch'), 'patch');
  return base;
}

function withRoot(base) {
  const pins = Object.fromEntries(
    Object.keys(pinnedLockDigests).map((relative) => [
      relative,
      digest(readFileSync(join(base, relative)))
    ])
  );
  return { pins, teardown: () => rmSync(base, { recursive: true, force: true }) };
}

test('the committed tree verifies against its pins', () => {
  assert.deepEqual(checkUpstreamLocks(root), []);
});

test('a consistent fixture verifies', () => {
  const base = fixture();
  const { pins, teardown } = withRoot(base);
  try {
    assert.deepEqual(checkUpstreamLocks(base, pins), []);
  } finally {
    teardown();
  }
});

test('editing a lock file without refreshing its pin fails', () => {
  const base = fixture();
  const { pins, teardown } = withRoot(base);
  try {
    const lockFile = join(base, appweaveModule, 'upstream.lock.json');
    writeFileSync(lockFile, readFileSync(lockFile, 'utf8').replace('"patches"', '"patches "'));
    const failures = checkUpstreamLocks(base, pins);
    assert.equal(failures.length, 1);
    assert.match(
      failures[0],
      new RegExp(`${appweaveModule}/upstream\\.lock\\.json: lock digest changed`)
    );
  } finally {
    teardown();
  }
});

test('vendor content diverging from the sealed archive digest fails', () => {
  const base = fixture();
  const { pins, teardown } = withRoot(base);
  try {
    writeFileSync(join(base, 'vendor/appweave/upstream.tar.gz'), 'tampered');
    const failures = checkUpstreamLocks(base, pins);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /vendor content diverged from the lock/);
  } finally {
    teardown();
  }
});

test('a missing vendor archive fails', () => {
  const base = fixture();
  const { pins, teardown } = withRoot(base);
  try {
    rmSync(join(base, 'vendor/appweave/upstream.tar.gz'));
    const failures = checkUpstreamLocks(base, pins);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /sealed archive is missing/);
  } finally {
    teardown();
  }
});

test('a patch the lock records but the tree lacks fails', () => {
  const base = fixture({ extraPatches: ['patches/gone.patch'] });
  const { pins, teardown } = withRoot(base);
  try {
    const failures = checkUpstreamLocks(base, pins);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /patches\/gone\.patch: locked patch file is missing/);
  } finally {
    teardown();
  }
});

test('missing lock files are reported, not thrown', () => {
  const base = mkdtempSync(join(tmpdir(), 'upstream-locks-empty-'));
  try {
    const failures = checkUpstreamLocks(base);
    assert.equal(failures.length, 2);
    assert.match(failures[0], /lock file is missing/);
    assert.match(failures[1], /lock file is missing/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
