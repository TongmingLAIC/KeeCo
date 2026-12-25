import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { openConsoleReleases, verifyConsolePackage } from '../../apps/api/src/console-releases.ts';
import { packConsoleRelease, publishConsoleRelease } from '../console-plugins.mjs';
import { firstPartyCodeFor } from '../../packages/plugin-platform/src/composition/trusted-code.ts';

const key = 'tenant-console';
const script = Buffer.from(
  'window.__ModuleLoader__.load({id:"@keeco/plugins/tenant-console",factory(require){return {}}});'
);
const build = { key, script, external: [] };

test('guides operators through offline publication and keeps stdout machine-readable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-console-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(import.meta.dirname, '..', 'console-plugins.mjs');
  const privateFile = join(root, 'private.pem');
  const publicKey = join(root, 'publisher.pem');
  const directory = join(root, 'private releases');
  const run = (status, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /BEGIN (?:PUBLIC|PRIVATE) KEY|private\.pem/);
    return result;
  };
  const keys = ['keygen', '--private-key', privateFile, '--public-key', publicKey];
  assert.match(run(0, ...keys).stderr, /已生成.*publisher\.pem/);
  assert.match(run(1, ...keys).stderr, /密钥文件已存在/);
  const privateKey = createPrivateKey(await readFile(privateFile));
  const file = join(root, 'tenant.keeco-console');
  assert.match(run(1, 'pack', key, '--private-key', cli, '--output', file).stderr, /仓库外/);
  await writeFile(file, await packConsoleRelease({ ...build, privateKey, version: '1.2.3' }));
  const source = ['--directory', directory, '--public-key', publicKey];
  assert.match(run(1, 'verify', ...source).stderr, /未找到已发布版本/);
  assert.match(
    run(1, 'publish', file, '--directory', file, '--public-key', publicKey).stderr,
    /--directory/
  );
  const upload = ['publish', file, ...source];
  const published = run(0, ...upload);
  assert.match(published.stdout, /^tenant-console 1\.2\.3 sha256:[a-f0-9]{64}\n$/);
  assert.match(published.stderr, /已发布.*1\.2\.3/);
  assert.match(run(1, ...upload).stderr, /release\.json/);
  const verified = run(0, 'verify', ...source);
  assert.equal(verified.stdout, published.stdout);
  const example = verified.stderr
    .split('\n\n')
    .find((block) => block.startsWith('consolePlugins:'));
  assert.deepEqual(yaml.load(example), { consolePlugins: { directory, publicKey } });
  assert.match(run(1, 'verify', '--public-key', file, '--directory', directory).stderr, /PEM 公钥/);
  const other = generateKeyPairSync('ed25519').publicKey;
  await writeFile(publicKey, other.export({ type: 'spki', format: 'pem' }));
  assert.match(run(1, 'verify', ...source).stderr, /tenant-console\/1\.2\.3.*验签失败/);
});

test('stale console builds do not change the plugin or deployment archive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-console-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'apps/api/dist'), { recursive: true });
  await writeFile(join(root, 'apps/api/package.json'), '{"version":"1.0.0"}');
  await writeFile(join(root, 'package-lock.json'), '{}');
  const plugins = join(root, 'packages/plugins');
  await mkdir(join(plugins, 'dist'), { recursive: true });
  await writeFile(join(plugins, 'package.json'), '{"name":"@keeco/plugins","version":"1.0.0"}');
  const digests = () =>
    Promise.all(
      ['@keeco/plugins', '@keeco/foundation'].map(
        async (name) => (await firstPartyCodeFor(root, name)).digest
      )
    );
  const add = async (path) => {
    const dir = join(plugins, 'dist', path);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'index.js'), 'export default {}');
  };
  const clean = await digests();
  await add('modules/tenant-console');
  await add('modules/platform-console');
  await add('releases/console-ui');
  assert.deepEqual(await digests(), clean);
  await add('modules/tenant-console-tools');
  assert.notDeepEqual(await digests(), clean);
});

test('preserves pinned console releases across atomic upgrades and cache changes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-console-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const config = { directory, publicKey: join(directory, 'publisher.pem') };
  const trust = (key) => writeFile(config.publicKey, key.export({ type: 'spki', format: 'pem' }));
  await trust(publicKey);
  const source = openConsoleReleases(config);
  assert.deepEqual(await source.list(), []);
  const publish = (version) => publishConsoleRelease({ ...build, directory, version, privateKey });
  const old = await publish('1.9.0');
  const latest = await publish('1.10.0');
  await assert.rejects(publish(old.version));
  assert.deepEqual(
    (await source.list()).map((entry) => entry.version),
    ['1.10.0', '1.9.0']
  );
  assert.deepEqual((await source.get(key, old.digest)).script, script);
  assert.equal(await source.get('platform-console', old.digest), undefined);
  await trust(generateKeyPairSync('ed25519').publicKey);
  assert.equal(await source.get(key, old.digest), undefined);
  await trust(publicKey);
  const file = join(directory, key, latest.version, latest.digest.slice(7) + '.keeco-console');
  const bytes = await readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(file, bytes);
  assert.equal(await source.get(key, latest.digest), undefined);
  assert.deepEqual(
    (await source.list()).map((entry) => entry.digest),
    [old.digest]
  );
  await assert.rejects(openConsoleReleases(config, true).list(), /Invalid console release/);
});

test('refuses an altered signature or a signed release for the wrong console ABI, identity or version', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bytes = await packConsoleRelease({ ...build, privateKey });
  const { payload } = JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString());
  assert.throws(() => verifyConsolePackage(bytes, generateKeyPairSync('ed25519').publicKey));
  for (const change of [
    { hostAbi: 'keeco-console-v2' },
    { hostScope: 'deployment' },
    { key: 'unknown' },
    { moduleId: '@keeco/plugins/platform-console' },
    { version: '../invalid' }
  ]) {
    const data = { ...payload, ...change };
    const signature = sign(null, Buffer.from(JSON.stringify(data)), privateKey).toString('base64');
    const header = Buffer.from(JSON.stringify({ payload: data, signature }) + '\n');
    assert.throws(() => verifyConsolePackage(Buffer.concat([header, script]), publicKey));
  }
});
