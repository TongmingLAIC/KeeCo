import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertAndroidPublisher,
  assertAndroidQr,
  inspectAndroidApk
} from '../release/android-channel.mjs';

const production = 'd8cb584878dcfddf5fd0c7751f84f02d33f3a230653985727ae45ba0d34ca0f2';
const testSigner = 'a'.repeat(64);
const manifest =
  "package: name='ac.cn.tlaic.keeco' versionCode='61' versionName='0.6.1'\nminSdkVersion:'24'\nnative-code: 'arm64-v8a' 'armeabi-v7a'\n";
const origin = 'https://app.example.com';
const filename = 'KeeCo-0.6.1-android-production.apk';
const path = `/downloads/mobile/android/v0.6.1/${filename}`;

function certificateOutput(fingerprint) {
  return `Signer #1 certificate SHA-256 digest: ${fingerprint}\n`;
}

test('Android staging requires the production signer on every supported SDK range', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-android-signing-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const apk = join(directory, 'candidate.apk');
  const fixture = 'fixture APK bytes';
  await writeFile(apk, fixture);

  const productionChecks = [];
  const candidate = await inspectAndroidApk(apk, async (tool, args) => {
    if (tool === 'aapt2') return manifest;
    assert.equal(tool, 'apksigner');
    assert.equal(args[0], 'verify');
    productionChecks.push(args.includes('--max-sdk-version') ? args.at(-2) : null);
    return certificateOutput(production);
  });
  assert.deepEqual(productionChecks, [null, '27', '32']);
  assert.deepEqual(candidate, {
    version: '0.6.1',
    versionCode: 61,
    certificateSha256: production,
    filename,
    path,
    sha256: createHash('sha256').update(fixture).digest('hex')
  });

  await assert.rejects(
    inspectAndroidApk(apk, async (tool) =>
      tool === 'aapt2' ? manifest : certificateOutput(testSigner)
    ),
    /production signing certificate/
  );
  await assert.rejects(
    inspectAndroidApk(apk, async (tool, args) =>
      tool === 'aapt2'
        ? manifest
        : certificateOutput(args.at(-2) === '27' ? testSigner : production)
    ),
    /through Android API 27/
  );
  await assert.rejects(
    inspectAndroidApk(apk, async (tool) =>
      tool === 'aapt2' ? manifest + 'application-debuggable\n' : certificateOutput(production)
    ),
    /non-debuggable/
  );
  await assert.rejects(
    inspectAndroidApk(apk, async (tool) =>
      tool === 'aapt2'
        ? manifest.replace("'armeabi-v7a'", "'armeabi-v7a' 'x86_64'")
        : certificateOutput(production)
    ),
    /arm64-v8a and armeabi-v7a only\. Found: arm64-v8a, armeabi-v7a, x86_64/
  );
});

test('the stable publisher and the Applications menu QR require the exact official APK URL', () => {
  const publisher = {
    origin,
    channel: 'stable',
    mobilePlatforms: ['android'],
    androidApkPath: path
  };
  const testOrigin = 'https://test.example.com';
  const testPath = '/downloads/mobile/android/v0.6.1/KeeCo-0.6.1-android.apk';
  const expected = origin + path;
  assertAndroidPublisher({ publisher }, origin, path);
  const current = {
    schemaVersion: 1,
    platform: 'android',
    channel: 'stable',
    version: '0.6.1',
    build: 61,
    path,
    sha256: 'a'.repeat(64),
    bytes: 1
  };
  assertAndroidPublisher(
    { publisher: { ...publisher, androidApkPath: testPath } },
    origin,
    path,
    current
  );
  assert.throws(() =>
    assertAndroidPublisher({ publisher }, origin, path, { ...current, channel: 'beta' })
  );
  for (const changes of [
    { origin: testOrigin },
    { androidApkPath: testPath },
    { channel: 'beta' },
    { mobilePlatforms: ['ios'] }
  ]) {
    assert.throws(
      () => assertAndroidPublisher({ publisher: { ...publisher, ...changes } }, origin, path),
      /official stable publisher/
    );
  }
  const entry = 'Applications menu';
  assertAndroidQr([expected], expected, entry);
  assert.throws(() => assertAndroidQr([testOrigin + testPath], expected, entry), /must scan to/);
  assert.throws(() => assertAndroidQr([origin + testPath], expected, entry), /must scan to/);
  assert.throws(() => assertAndroidQr([], expected, entry), /must scan to/);
});
