import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  historyUrl,
  parseLinuxDownloads,
  parseReleaseHistory,
  releaseHistoryMaxBytes,
  releaseHistoryMaxRecords
} from '../../packages/contracts/src/download-publisher.ts';
import { publishChannel } from '../release/channel-storage.mjs';
import { publishUpdates, readUpdatePlan } from '../release/publish-updates.mjs';

const origin = 'https://updates.example.com';
const common = { schemaVersion: 1, origin, channel: 'stable' };
const ios = { version: '1.0.0', build: 7, url: 'https://apps.apple.com/us/app/keeco/id12345' };
const desktop = 'desktop/channels/stable/';
const mobile = 'mobile/channels/stable/';
const historyPath = desktop + 'history.json';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-updates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const downloads = join(root, 'downloads');
  await mkdir(downloads);
  return {
    root,
    downloads,
    publish: (plan, privateKey) =>
      publishUpdates({ downloads, plan: { ...common, ...plan }, privateKey }),
    json: async (path) => JSON.parse(await readFile(join(downloads, path), 'utf8')),
    target: (platform, arch, format) => ({
      platform,
      arch,
      format,
      directory: root,
      acceptance: 'verified'
    })
  };
}

test('reads the exported iOS version and build, rejects wrong origins and dotted build rollback', async (t) => {
  const { root, publish, json } = await fixture(t);
  const buildInfo = join(root, 'build-info.json');
  const file = join(root, 'plan.json');
  const info = { platform: 'ios', origin, version: ios.version, build: '7.10.2' };
  await writeFile(file, JSON.stringify({ ...common, ios: { buildInfo, url: ios.url } }));
  await writeFile(buildInfo, JSON.stringify(info));
  await publish(await readUpdatePlan(file));
  assert.equal((await json(mobile + 'ios.json')).build, '7.10.2');
  await assert.rejects(publish({ ios: { ...ios, build: '7.9.9' } }), /rollback/);
  await publish({ ios: { ...ios, build: 8 } });
  await writeFile(buildInfo, JSON.stringify({ ...info, origin: 'https://example.org' }));
  await assert.rejects(readUpdatePlan(file));
});

test('publishes independent Mac App Store and TestFlight metadata without a downloadable PKG', async (t) => {
  const { root, downloads, publish, json } = await fixture(t);
  const macos = {
    version: '1.2.3',
    build: 9,
    url: 'https://apps.apple.com/app/id54321',
    notes: 'Mac notes'
  };
  const path = desktop + 'macos.json';
  const buildInfo = join(root, 'build-info.json');
  const file = join(root, 'plan.json');
  await writeFile(
    buildInfo,
    JSON.stringify({
      platform: 'darwin',
      distribution: 'mas',
      version: macos.version,
      buildNumber: '9',
      updateChannel: origin + '/downloads/' + path
    })
  );
  await writeFile(
    file,
    JSON.stringify({ ...common, macos: { buildInfo, url: macos.url, notes: macos.notes } })
  );
  assert.deepEqual((await readUpdatePlan(file)).macos, macos);
  const stable = { schemaVersion: 1, platform: 'macos', channel: 'stable', ...macos };
  const requests = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === historyUrl(common)) return globalThis.Response.json(await json(historyPath));
    assert.equal(url, origin + '/downloads/' + path);
    return globalThis.Response.json(await json(path));
  });
  await publishUpdates({ downloads, plan: { ...common, macos }, verifyOrigin: true });
  assert.equal(requests.mock.callCount(), 2);
  assert.deepEqual(await json(path), stable);
  assert.deepEqual(await readdir(join(downloads, 'desktop')), ['channels']);
  await publish({ ios });
  await publish({
    channel: 'beta',
    macos: { ...macos, url: 'https://testflight.apple.com/join/Mac42' }
  });
  assert.equal((await json('desktop/channels/beta/macos.json')).channel, 'beta');
  assert.deepEqual(await json(path), stable);
  await assert.rejects(publish({ macos: { ...macos, build: 8 } }), /rollback/);
  await assert.rejects(publish({ macos: { ...macos, version: '1.2.2', build: 10 } }), /rollback/);
  for (const patch of [
    { version: '1.2.3-beta.1' },
    { build: '1.2' },
    { build: 0 },
    { build: 1_000_000_000 },
    { url: 'https://testflight.apple.com/join/Mac42' },
    { url: origin + '/KeeCo.pkg' }
  ])
    await assert.rejects(publish({ macos: { ...macos, ...patch } }));
  await publish({ macos: { ...macos, version: '1.2.4', build: 1 } });
  assert.equal((await json(path)).build, 1);
  assert.equal((await json(mobile + 'ios.json')).version, ios.version);
});

test('partial publications retain other targets, isolate channels and reject rollback or replacement', async (t) => {
  const { root, downloads, publish, json, target } = await fixture(t);
  const desktopDir = join(downloads, desktop);
  await mkdir(desktopDir, { recursive: true });
  const name = 'KeeCo-1.0.0-mac-arm64.dmg';
  const legacy = {
    platform: 'darwin',
    arch: 'arm64',
    version: '1.0.0',
    acceptance: 'verified',
    bytes: 1,
    sha256: 'a'.repeat(64),
    url: origin + '/downloads/desktop/v1.0.0/' + name
  };
  await writeFile(
    join(desktopDir, 'downloads.json'),
    JSON.stringify({ schemaVersion: 1, downloads: [legacy] })
  );
  const win = 'KeeCo-2.0.0-win-x64.exe';
  const deb = 'KeeCo-2.0.0-linux-arm64.deb';
  const image = 'KeeCo-2.0.0-linux-arm64.AppImage';
  for (const filename of [win, deb, image, 'KeeCo-2.0.0-private-x64.zip', 'private.pem'])
    await writeFile(join(root, filename), filename);
  const plan = {
    desktop: {
      version: '2.0.0',
      targets: [
        target('win32', 'x64'),
        target('linux', 'arm64', 'deb'),
        target('linux', 'arm64', 'AppImage')
      ]
    },
    notes: 'Release notes'
  };
  await publish(plan);
  const [first] = parseReleaseHistory(await json(historyPath), common);
  assert.equal(first.version, '2.0.0');
  assert.equal(first.notes, plan.notes);
  assert.deepEqual(
    first.downloads.map((item) => item.format),
    ['exe', 'deb', 'AppImage']
  );
  await publish({ ios });
  await publish({
    channel: 'beta',
    ios: { ...ios, url: 'https://testflight.apple.com/join/Ab12' }
  });
  await publish(plan);
  const records = parseReleaseHistory(await json(historyPath), common);
  assert.equal(records.length, 2);
  assert.equal(records[0].build, ios.build);
  assert.deepEqual(records[1], first);
  assert.deepEqual(
    (await readdir(join(downloads, 'desktop/v2.0.0'))).sort(),
    [win, deb, image].sort()
  );
  const catalog = await json(desktop + 'downloads.json');
  assert.deepEqual(catalog.downloads[0], legacy);
  assert.equal(catalog.downloads[1].notes, 'Release notes');
  assert.equal(JSON.stringify(catalog).includes(root), false);
  const linux = parseLinuxDownloads(await json(desktop + 'linux.json'), common);
  assert.deepEqual(
    linux.map((item) => item.format),
    ['deb', 'AppImage']
  );
  assert.equal((await json(mobile + 'ios.json')).url, ios.url);
  assert.equal((await json('mobile/channels/beta/ios.json')).channel, 'beta');
  await assert.rejects(publish({ ios: { ...ios, build: 6 } }), /rollback/);
  await assert.rejects(publish({ ios: { ...ios, url: 'https://example.com/app/id12345' } }));
  await publish({ ios: { ...ios, version: '1.1.0', build: 1 } });
  await assert.rejects(publish({ ios }), /rollback/);
  await writeFile(join(root, 'KeeCo-1.0.0-win-x64.exe'), 'older');
  await assert.rejects(
    publish({ desktop: { version: '1.0.0', targets: [target('win32', 'x64')] } }),
    /rollback/
  );
  await writeFile(join(root, win), 'changed');
  await assert.rejects(publish(plan), /immutable/);
  assert.equal(await readFile(join(downloads, 'desktop/v2.0.0', win), 'utf8'), win);
  assert.deepEqual(await json(desktop + 'downloads.json'), catalog);
});

test('publishes an optional direct PKG beside the DMG and keeps legacy EXE URLs canonical', async (t) => {
  const { root, downloads, publish, json, target } = await fixture(t);
  const mac = 'KeeCo-1.2.3-mac-arm64';
  await writeFile(join(root, mac + '.dmg'), 'DMG');
  await writeFile(join(root, 'KeeCo-1.2.3-win-x64-unsigned.exe'), 'EXE');
  const plan = {
    desktop: {
      version: '1.2.3',
      targets: [{ ...target('darwin', 'arm64'), pkg: true }, target('win32', 'x64')]
    }
  };
  await assert.rejects(publish(plan), /ENOENT/);
  await writeFile(join(root, mac + '.pkg'), 'PKG');
  await publish(plan);
  assert.equal(await readFile(join(downloads, 'desktop/v1.2.3', mac + '.pkg'), 'utf8'), 'PKG');
  const [record] = parseReleaseHistory(await json(historyPath), common);
  assert.deepEqual(
    record.downloads.map((item) => item.format),
    ['dmg', 'pkg', 'exe']
  );
  assert.throws(() =>
    parseReleaseHistory(
      { schemaVersion: 1, channel: 'stable', records: [record] },
      { ...common, origin: 'https://other.example.com' }
    )
  );
  const { downloads: entries } = await json(desktop + 'downloads.json');
  assert.deepEqual(entries[0].pkg, {
    url: origin + '/downloads/desktop/v1.2.3/' + mac + '.pkg',
    bytes: 3,
    sha256: createHash('sha256').update('PKG').digest('hex')
  });
  assert.deepEqual(
    entries.map((item) => item.url.split('/').pop()),
    [mac + '.dmg', 'KeeCo-1.2.3-win-x64.exe']
  );
});

test('accepts only platform and channel specific release links', () => {
  const url = origin + '/downloads/mobile/android/v1.0.0/KeeCo-1.0.0-android-production.apk';
  const apk = { platform: 'android', format: 'apk', url };
  const store = { platform: 'ios', format: 'store', url: ios.url };
  const read = (downloads) =>
    parseReleaseHistory(
      {
        schemaVersion: 1,
        channel: 'stable',
        records: [
          { publishedAt: '2026-12-01T00:00:00.000Z', version: '1.0.0', build: 7, downloads }
        ]
      },
      common
    );
  assert.deepEqual(read([apk, store])[0].downloads, [apk, store]);
  for (const item of [
    { ...apk, url: url.replace('1.0.0', '1.0.1') },
    { ...apk, url: url + '?next=https://other.example.com' },
    { ...apk, arch: 'x64' },
    { ...store, url: 'https://testflight.apple.com/join/Mac42' },
    { ...store, url: 'https://other.example.com/app/id12345' }
  ])
    assert.throws(() => read([item]));
  assert.throws(() => read([apk, apk]));
});

test('trims the oldest builds to the channel history byte limit and rolls back stale history', async (t) => {
  const { downloads, publish, json } = await fixture(t);
  const previous = {
    schemaVersion: 1,
    channel: 'stable',
    records: Array.from({ length: releaseHistoryMaxRecords }, (_, i) => ({
      publishedAt: '2025-01-01T00:00:00.000Z',
      version: ios.version,
      build: releaseHistoryMaxRecords - i,
      notes: '改'.repeat(800),
      downloads: [{ platform: 'ios', format: 'store', url: ios.url }]
    }))
  };
  await mkdir(join(downloads, desktop), { recursive: true });
  await writeFile(join(downloads, historyPath), JSON.stringify(previous));
  const plan = { ...common, ios: { ...ios, build: 100, notes: '新'.repeat(2000) } };
  await publish(plan);
  const history = await json(historyPath);
  const records = parseReleaseHistory(history, common);
  assert.equal(records[0].build, 100);
  assert.equal(records[1].build, releaseHistoryMaxRecords);
  assert.ok(records.length < releaseHistoryMaxRecords);
  assert.ok(Buffer.byteLength(JSON.stringify(history)) < releaseHistoryMaxBytes);
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === historyUrl(common)) return globalThis.Response.json(history);
    assert.equal(url, origin + '/downloads/' + mobile + 'ios.json');
    return globalThis.Response.json(await json(mobile + 'ios.json'));
  });
  await assert.rejects(
    publishUpdates({
      downloads,
      plan: { ...common, ios: { ...ios, build: 101 } },
      verifyOrigin: true
    }),
    /metadata.*history\.json/
  );
  assert.deepEqual(await json(historyPath), history);
  assert.equal((await json(mobile + 'ios.json')).build, 100);
});

test('signs notes and a verified payload, refuses unsigned or mismatched-key replacement', async (t) => {
  const { root, publish, json, target } = await fixture(t);
  const name = 'KeeCo-1.2.3-win-x64.exe';
  const data = Buffer.from('test payload');
  await writeFile(join(root, name), data);
  await writeFile(join(root, name + '.blockmap'), 'blockmap');
  await writeFile(
    join(root, 'latest.yml'),
    JSON.stringify({
      version: '1.2.3',
      files: [
        { url: name, size: data.length, sha512: createHash('sha512').update(data).digest('base64') }
      ]
    })
  );
  const plan = {
    desktop: {
      version: '1.2.3',
      targets: [{ ...target('win32', 'x64'), updateAccepted: true }],
      notes: 'New feature'
    }
  };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const directory = join(root, 'release');
  await mkdir(directory);
  const feedUrl = origin + '/downloads/desktop/channels/stable/win32-x64.json';
  await writeFile(
    join(root, 'build-info.json'),
    JSON.stringify({
      version: '1.2.3',
      arch: 'x64',
      platform: 'win32',
      distribution: 'direct',
      updateChannel: feedUrl
    })
  );
  await writeFile(
    join(root, 'desktop-update.json'),
    JSON.stringify({
      feedUrl,
      publicKey: publicKey.export({ format: 'pem', type: 'spki' })
    })
  );
  const differentKey = generateKeyPairSync('ed25519').privateKey.export({
    type: 'pkcs8',
    format: 'pem'
  });
  const generated = {
    desktop: { ...plan.desktop, targets: [{ ...plan.desktop.targets[0], directory }] }
  };
  await assert.rejects(publish(generated, differentKey), /signing key/);
  await assert.rejects(publish(generated), /update channel/);
  await publish(plan, key);
  const feed = await json(desktop + 'win32-x64.json');
  const payload = Buffer.from(feed.payload, 'base64');
  assert.ok(verify(null, payload, publicKey, Buffer.from(feed.signature, 'base64')));
  assert.equal(JSON.parse(payload).updateInfo.releaseNotes, 'New feature');
  await assert.rejects(publish(plan), /private key/);
  const other = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  await assert.rejects(publish(plan, other), /signature/);
  await publish(plan, key);
});

test('failed post-promotion verification restores the previous view and excludes concurrent writers', async (t) => {
  const { downloads, publish, json } = await fixture(t);
  await publish({ ios });
  const prior = await json(mobile + 'ios.json');
  const next = { ...prior, build: 8 };
  await assert.rejects(
    publishChannel(downloads, 'stable', async () => ({
      updates: new Map([
        ['ios.json', next],
        ['downloads.json', { schemaVersion: 1, downloads: [] }]
      ]),
      assets: [],
      async verify() {
        assert.deepEqual(await json(mobile + 'ios.json'), next);
        assert.deepEqual((await json(desktop + 'downloads.json')).downloads, []);
        await assert.rejects(publish({ ios }), { code: 'EEXIST' });
        throw new Error('QR verification failed');
      }
    })),
    /QR verification failed/
  );
  assert.deepEqual(await json(mobile + 'ios.json'), prior);
  await assert.rejects(json(desktop + 'downloads.json'), { code: 'ENOENT' });
});

test('verifyOrigin requires a valid public byte range before exposing any new metadata', async (t) => {
  const { root, downloads, json, target } = await fixture(t);
  const name = 'KeeCo-1.0.0-win-x64.exe';
  const plan = { ...common, desktop: { version: '1.0.0', targets: [target('win32', 'x64')] } };
  await writeFile(join(root, name), 'EXE');
  const publish = () => publishUpdates({ downloads, plan, verifyOrigin: true });
  const ranges = [
    { status: 200, headers: { 'Content-Range': 'bytes 0-0/3' } },
    { status: 206, headers: { 'Content-Range': 'bytes 0-0/4' } },
    { status: 206, headers: { 'Content-Range': 'bytes 0-0/3' } }
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (url === historyUrl(common)) return globalThis.Response.json(await json(historyPath));
    if (url === origin + '/downloads/' + desktop + 'downloads.json')
      return globalThis.Response.json(await json(desktop + 'downloads.json'));
    assert.equal(url, origin + '/downloads/desktop/v1.0.0/' + name);
    const headers = new globalThis.Headers(options.headers);
    assert.equal(headers.get('range'), 'bytes=0-0');
    assert.equal(headers.get('accept-encoding'), 'identity');
    assert.equal(await readFile(join(downloads, 'desktop/v1.0.0', name), 'utf8'), 'EXE');
    await assert.rejects(json(desktop + 'downloads.json'), { code: 'ENOENT' });
    return new globalThis.Response('E', ranges.shift());
  });
  await assert.rejects(publish(), /Range/);
  await assert.rejects(publish(), /Range/);
  await publish();
  assert.equal(ranges.length, 0);
  assert.equal((await json(desktop + 'downloads.json')).downloads[0].version, '1.0.0');
});

test('verifyOrigin restores both desktop and mobile catalogs if one public response is stale', async (t) => {
  const { root, downloads, publish, json, target } = await fixture(t);
  const targets = [target('win32', 'x64')];
  for (const version of ['1.0.0', '1.0.1'])
    await writeFile(join(root, `KeeCo-${version}-win-x64.exe`), 'EXE');
  await publish({ ios, desktop: { version: '1.0.0', targets } });
  const priorDesktop = await json(desktop + 'downloads.json');
  const priorMobile = await json(mobile + 'ios.json');
  const plan = { ...common, ios: { ...ios, build: 8 }, desktop: { version: '1.0.1', targets } };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === origin + '/downloads/desktop/v1.0.1/KeeCo-1.0.1-win-x64.exe')
      return new globalThis.Response('E', {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-0/3' }
      });
    assert.equal((await json(mobile + 'ios.json')).build, 8);
    assert.equal((await json(desktop + 'downloads.json')).downloads[0].version, '1.0.1');
    if (url === origin + '/downloads/' + mobile + 'ios.json')
      return globalThis.Response.json(await json(mobile + 'ios.json'));
    assert.equal(url, origin + '/downloads/' + desktop + 'downloads.json');
    return globalThis.Response.json(priorDesktop);
  });
  await assert.rejects(
    publishUpdates({ downloads, plan, verifyOrigin: true }),
    /metadata.*downloads\.json/
  );
  assert.deepEqual(await json(desktop + 'downloads.json'), priorDesktop);
  assert.deepEqual(await json(mobile + 'ios.json'), priorMobile);
});

test('refuses redirected source files, publication paths and destination conflicts', async (t) => {
  const { root, downloads, publish, target } = await fixture(t);
  const name = 'KeeCo-1.0.0-win-x64.exe';
  const plan = { desktop: { version: '1.0.0', targets: [target('win32', 'x64')] } };
  await writeFile(join(root, 'private.pem'), 'sensitive');
  await symlink('private.pem', join(root, name));
  await assert.rejects(publish(plan), /regular release file/);
  await rm(join(root, name));
  await writeFile(join(root, name), 'expected');
  await symlink(root, join(downloads, 'desktop/v1.0.0'));
  await assert.rejects(publish(plan), /Unexpected link/);
  await rm(join(downloads, 'desktop/v1.0.0'));
  await mkdir(join(downloads, 'desktop/v1.0.0'));
  await writeFile(join(downloads, 'desktop/v1.0.0', name), 'unexpected');
  await assert.rejects(publish(plan), /immutable/);
});
