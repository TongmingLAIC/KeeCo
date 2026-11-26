import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readCheckoutRelease } from '../lib/release-receipt.mjs';

test('readCheckoutRelease falls back only on ENOENT and respects KEECO_RELEASE overrides', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeco-release-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(readCheckoutRelease({ cwd: dir, env: {} }), null);
  assert.equal(readCheckoutRelease({ cwd: dir, env: {}, fallback: 'development' }), 'development');
  assert.equal(
    readCheckoutRelease({
      cwd: dir,
      env: { KEECO_RELEASE: '  keeco-0123456789ab  ' },
      fallback: 'development'
    }),
    'keeco-0123456789ab'
  );
  assert.equal(
    readCheckoutRelease({ cwd: dir, env: { KEECO_RELEASE: '   ' }, fallback: 'development' }),
    'development'
  );
  assert.throws(
    () => readCheckoutRelease({ cwd: dir, env: { KEECO_RELEASE: 'bad label' } }),
    /Invalid KEECO_RELEASE/
  );

  const manifest = join(dir, 'release-manifest.json');
  writeFileSync(manifest, JSON.stringify({ release: 'keeco-fedcba987654' }) + '\n');
  assert.equal(readCheckoutRelease({ cwd: dir, env: {} }), 'keeco-fedcba987654');
  assert.equal(
    readCheckoutRelease({ cwd: dir, env: { KEECO_RELEASE: 'keeco-override0000' } }),
    'keeco-override0000'
  );

  for (const invalid of [
    '{broken',
    '{}',
    JSON.stringify({ release: '   ' }),
    JSON.stringify({ release: 'bad label' })
  ]) {
    writeFileSync(manifest, invalid);
    assert.throws(
      () => readCheckoutRelease({ cwd: dir, env: {} }),
      /Invalid release-manifest\.json/
    );
    assert.throws(
      () => readCheckoutRelease({ cwd: dir, env: { KEECO_RELEASE: 'keeco-override0000' } }),
      /Invalid release-manifest\.json/
    );
  }
});
