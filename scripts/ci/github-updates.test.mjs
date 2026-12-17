import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyReleaseAssets } from '../release/sync-github-release.mjs';
import { desktopPublisher } from '../release/desktop-build.mjs';

test('direct desktop builds include a channel by default, with no fallback for signed feeds or store builds', () => {
  const stable = { version: '1.0.0', env: {} };
  assert.equal(desktopPublisher(stable).channel, 'stable');
  const beta = desktopPublisher({
    version: '1.0.1-beta.1',
    env: { KEECO_UPDATE_ORIGIN: 'https://packages.example.com' }
  });
  assert.equal(beta.channel, 'beta');
  assert.equal(beta.origin, 'https://packages.example.com');
  assert.equal(desktopPublisher({ ...stable, store: true }), null);
  assert.equal(
    desktopPublisher({ ...stable, signed: true, updateConfigPath: 'public.json' }),
    null
  );
  assert.throws(() => desktopPublisher({ ...stable, updateConfigPath: 'public.json' }));
  assert.throws(() => desktopPublisher({ ...stable, manualOrigin: 'http://packages.example.com' }));
});

test('GitHub sync requires exact published installers, version, channel, size and digest', () => {
  const file = { name: 'KeeCo-1.2.3-win-x64.exe', bytes: 5, sha256: 'a'.repeat(64) };
  const plan = { channel: 'stable', desktop: { version: '1.2.3' } };
  const item = { name: file.name, size: file.bytes, digest: 'sha256:' + file.sha256 };
  const release = { tag_name: 'v1.2.3', prerelease: false, draft: false, assets: [item] };
  verifyReleaseAssets(release, plan, [file]);
  for (const patch of [
    { tag_name: 'v1.2.2' },
    { tag_name: '../path' },
    { prerelease: true },
    { draft: true },
    { assets: [] },
    { assets: [item, item] },
    { assets: [{ ...item, digest: 'sha256:' + 'b'.repeat(64) }] },
    { assets: [{ ...item, size: 2 }] },
    { assets: [item, { ...item, name: 'extra.dmg' }] }
  ])
    assert.throws(() => verifyReleaseAssets({ ...release, ...patch }, plan, [file]));
});

test('GitHub sync matches Apple marketing versions without accepting a store PKG', () => {
  const release = { tag_name: 'v1.2.3-beta.4+build', prerelease: true, draft: false, assets: [] };
  const macos = { version: '1.2.3' };
  const plan = { channel: 'beta', macos };
  verifyReleaseAssets(release, plan, []);
  verifyReleaseAssets(release, { ...plan, ios: { version: '1.2.3' } }, []);
  assert.throws(
    () => verifyReleaseAssets({ ...release, tag_name: 'v1.2.4-beta.1' }, plan, []),
    /version/
  );
  assert.throws(
    () => verifyReleaseAssets({ ...release, assets: [{ name: 'KeeCo.pkg' }] }, plan, []),
    /unplanned/
  );
});
