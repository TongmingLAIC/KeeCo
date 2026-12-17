import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// Brand icon integrity guard. Every desktop icon surface (tray, window,
// taskbar grouping, packaged bundle) must derive from public/keeco.png; the
// manifest pins the exact bytes so an accidental swap back to a placeholder
// (solid circle) or a divergent brand asset fails CI instead of shipping.
import manifest from './icon-assets.json' with { type: 'json' };

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

function sha256(path) {
  return createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');
}

test('every pinned icon asset exists and matches its sha256 manifest entry', () => {
  for (const [asset, expected] of Object.entries(manifest.assets)) {
    assert.equal(
      sha256(asset),
      expected,
      `${asset} drifted from the pinned brand asset; regenerate via apps/desktop/scripts/generate-tray-icons.mjs`
    );
  }
});

test('public/logo-mark.png stays byte-identical to public/keeco.png', () => {
  assert.equal(
    sha256('public/logo-mark.png'),
    sha256('public/keeco.png'),
    'logo-mark.png diverged from the brand source keeco.png'
  );
});

test('the packaged window icon is a verbatim copy of public/keeco.png', () => {
  assert.equal(
    sha256('apps/desktop/resources/icons/keeco.png'),
    sha256('public/keeco.png'),
    'resources/icons/keeco.png must be the brand source verbatim'
  );
});
