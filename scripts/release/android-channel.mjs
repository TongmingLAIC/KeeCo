import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import {
  downloadPublisherPath,
  downloadPublisherSchema,
  mobileUpdateManifestSchema,
  mobileUpdateManifestUrl
} from '../../packages/contracts/src/download-publisher.ts';

// Public certificate from the first KeeCo Android production release (0.6.0).
const productionCertificate = 'd8cb584878dcfddf5fd0c7751f84f02d33f3a230653985727ae45ba0d34ca0f2';
const applicationId = 'ac.cn.tlaic.keeco';
// The x86 ABIs exist for emulators; a production APK that carries them only grows.
const deviceAbis = ['arm64-v8a', 'armeabi-v7a'];
const checksumsFilename = 'SHA256SUMS.txt';
const apkContentType = 'application/vnd.android.package-archive';
const exec = promisify(execFile);

async function runTool(command, args) {
  const { stdout } = await exec(command, args, { encoding: 'utf8', timeout: 60_000 });
  return stdout;
}

async function sha256(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

export async function inspectAndroidApk(apk, run = runTool) {
  const manifest = await run('aapt2', ['dump', 'badging', apk]);
  const pkg = /^package: name='([^']+)' versionCode='([1-9]\d*)' versionName='([^']+)'/m.exec(
    manifest
  );
  const sdk = /^(?:minSdkVersion|sdkVersion):'([1-9]\d*)'$/m.exec(manifest);
  if (!pkg || pkg[1] !== applicationId || !sdk) {
    throw new Error(`Expected an Android APK for ${applicationId} with a version and minimum SDK.`);
  }
  const [, , versionCode, version] = pkg;
  if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version)) {
    throw new Error('The APK versionName must be a version suitable for the public download path.');
  }

  // apksigner reports the newest applicable signer. Check the older signing
  // schemes too, in case a prior key still applies to older Android versions.
  const olderSdkLimits = [23, 27, 32].filter((limit) => limit >= Number(sdk[1]));
  for (const limit of [undefined, ...olderSdkLimits]) {
    const range = limit === undefined ? [] : ['--max-sdk-version', String(limit)];
    const info = await run('apksigner', ['verify', '--verbose', '--print-certs', ...range, apk]);
    const signers = [
      ...info.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})\s*$/gim)
    ];
    if (signers.length !== 1 || signers[0][1].toLowerCase() !== productionCertificate) {
      const scope = limit === undefined ? '' : ` through Android API ${limit}`;
      throw new Error(`The APK must use the KeeCo production signing certificate${scope}.`);
    }
    if (/^Verified using v3\.1 scheme .*: true\s*$/m.test(info)) {
      throw new Error(
        'The KeeCo production channel requires one signing key across Android versions.'
      );
    }
  }
  if (/^application-debuggable\s*$/m.test(manifest)) {
    throw new Error('The APK must be a non-debuggable Android release build.');
  }
  const nativeCode = /^native-code:(.*)$/m.exec(manifest)?.[1] ?? '';
  const abis = [...nativeCode.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
  if (abis.join(' ') !== deviceAbis.join(' ')) {
    throw new Error(
      `The APK must carry native code for ${deviceAbis.join(' and ')} only. Found: ${abis.join(', ') || 'none'}.`
    );
  }

  const filename = `KeeCo-${version}-android-production.apk`;
  return {
    version,
    versionCode: Number(versionCode),
    certificateSha256: productionCertificate,
    filename,
    path: `/downloads/mobile/android/v${version}/${filename}`,
    sha256: await sha256(createReadStream(apk))
  };
}

function checksumLine(release) {
  return `${release.sha256}  ${release.filename}`;
}

export async function stageAndroidApk(apk, release, output) {
  // A new directory prevents a retry from overwriting a prior release.
  await mkdir(output);
  try {
    await copyFile(apk, join(output, release.filename));
    await writeFile(join(output, checksumsFilename), `${checksumLine(release)}\n`);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

async function get(url) {
  const response = await globalThis.fetch(url, {
    cache: 'no-store',
    redirect: 'error',
    signal: globalThis.AbortSignal.timeout(90_000)
  });
  if (response.status !== 200) {
    throw new Error(`Expected HTTP 200 from ${url}. Received ${response.status}.`);
  }
  return response;
}

export function assertAndroidPublisher(response, origin, path, manifest) {
  const publisher = response?.publisher;
  const active = manifest && mobileUpdateManifestSchema.parse(manifest);
  if (
    publisher?.origin !== origin ||
    publisher.channel !== 'stable' ||
    !Array.isArray(publisher.mobilePlatforms) ||
    !publisher.mobilePlatforms.includes('android') ||
    (active
      ? active.platform !== 'android' || active.channel !== 'stable' || active.path !== path
      : publisher.androidApkPath !== path)
  ) {
    throw new Error(`The official stable publisher must advertise ${origin}${path}.`);
  }
}

export function assertAndroidQr(payloads, expectedUrl, entry) {
  if (!Array.isArray(payloads) || payloads.length !== 1 || payloads[0] !== expectedUrl) {
    throw new Error(`The ${entry} QR code must scan to ${expectedUrl}.`);
  }
}

async function verifyMenuQr(origin, apkUrl, work) {
  const { chromium } = await import('playwright');
  const decoder = join(work, 'decode-qr');
  const source = fileURLToPath(new URL('../lib/decode-qr.swift', import.meta.url));
  await runTool('swiftc', [source, '-o', decoder]);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 2,
      serviceWorkers: 'block'
    });
    page.setDefaultTimeout(15_000);
    const url = `${origin}/`;
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (response?.status() !== 200 || response.url() !== url) {
      throw new Error(`The official application must load at ${url}.`);
    }
    const menuTrigger = page.getByRole('button', {
      name: /^(?:账户菜单|应用菜单|Account menu|Application menu)$/
    });
    await menuTrigger.waitFor();
    const name = /^(?:Android 下载二维码|Android download QR code)$/;
    const close = page.getByRole('dialog').getByRole('button', { name: /^(?:关闭|Close)$/ });
    if (await close.isVisible()) {
      await close.click();
      await close.waitFor({ state: 'hidden' });
    }

    await menuTrigger.click();
    // Loading the catalogs repositions the flyout under a stationary pointer.
    await page.getByRole('menuitem', { name: /^(?:应用程序|Applications)$/ }).press('ArrowRight');
    await page.getByRole('menuitem', { name: 'Android', exact: true }).press('ArrowRight');
    const link = page
      .getByRole('menu', { name: 'Android', exact: true })
      .getByRole('menuitem', { name });
    await link.hover({ trial: true });
    if ((await link.getAttribute('href')) !== apkUrl) {
      throw new Error(`The Applications menu must link to ${apkUrl}.`);
    }
    const path = join(work, 'android-menu-qr.png');
    await link.locator('.keeco-qr').screenshot({ path, animations: 'disabled' });
    assertAndroidQr(JSON.parse(await runTool(decoder, [path])), apkUrl, 'Applications menu');
  } finally {
    await browser.close();
  }
}

export async function verifyAndroidRelease(release, origin, work, expectedManifest) {
  const apkUrl = origin + release.path;
  const publisher = await (await get(origin + downloadPublisherPath)).json();
  let manifest;
  if (expectedManifest || publisher?.publisher?.androidApkPath !== release.path) {
    const url = mobileUpdateManifestUrl({ origin, channel: 'stable' }, 'android');
    manifest = mobileUpdateManifestSchema.parse(await (await get(url)).json());
    if (
      manifest.sha256 !== release.sha256 ||
      manifest.build !== release.versionCode ||
      manifest.version !== release.version ||
      (expectedManifest && !isDeepStrictEqual(manifest, expectedManifest))
    )
      throw new Error('The official Android update manifest differs from the staged release.');
  }
  assertAndroidPublisher(publisher, origin, release.path, manifest);

  const checksums = await get(new URL(checksumsFilename, apkUrl).href);
  if (!(await checksums.text()).split(/\r?\n/).includes(checksumLine(release))) {
    throw new Error('The official SHA256SUMS.txt must contain the staged APK checksum.');
  }

  const apk = await get(apkUrl);
  if (
    apk.headers.get('content-type')?.split(';')[0] !== apkContentType ||
    !/^attachment(?:;|$)/i.test(apk.headers.get('content-disposition') ?? '')
  ) {
    await apk.body?.cancel();
    throw new Error('The official URL must serve the APK as a downloadable attachment.');
  }
  if (!apk.body || (await sha256(apk.body)) !== release.sha256) {
    throw new Error('The official APK bytes differ from the signed staging artifact.');
  }
  await verifyMenuQr(origin, apkUrl, work);
}

async function main([command, ...args]) {
  const { values } = parseArgs({
    args,
    options: {
      apk: { type: 'string' },
      output: { type: 'string' },
      origin: { type: 'string' }
    }
  });
  const staging = command === 'stage' && values.output && !values.origin;
  const checking = command === 'verify' && values.origin && !values.output;
  if (!values.apk || !(staging || checking)) {
    throw new Error(
      'Usage:\n' +
        '  android-channel.mjs stage --apk FILE --output NEW_DIRECTORY\n' +
        '  android-channel.mjs verify --apk FILE --origin HTTPS_ORIGIN'
    );
  }
  const origin = downloadPublisherSchema.shape.origin.safeParse(values.origin);
  if (checking && !origin.success) {
    throw new Error('--origin must be the canonical HTTPS origin of the official website.');
  }
  const work = await mkdtemp(join(tmpdir(), 'keeco-android-release-'));
  try {
    const apk = join(work, 'candidate.apk');
    await copyFile(resolve(values.apk), apk);
    const release = await inspectAndroidApk(apk);
    if (staging) await stageAndroidApk(apk, release, resolve(values.output));
    else await verifyAndroidRelease(release, origin.data, work);
    console.log(JSON.stringify({ ...release, checked: command }, null, 2));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
