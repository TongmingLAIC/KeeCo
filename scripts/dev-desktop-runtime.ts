import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/** A certificate fingerprint is local developer configuration. Never select a release identity. */
export async function prepareDevDesktopRuntime(binary: string): Promise<string> {
  if (process.platform === 'win32') return prepareWindowsRuntime(binary);
  if (process.platform !== 'darwin') return binary;
  const source = resolve(dirname(binary), '../..');
  const identityFile = resolve('.local/dev-macos-signing-identity');
  if (!existsSync(identityFile)) {
    // Retain the existing identity on development machines without a configured certificate.
    const signature = spawnSync('/usr/bin/codesign', ['-dv', source], { encoding: 'utf8' });
    if (
      signature.status !== 0 ||
      !signature.stderr.includes('Info.plist=not bound') ||
      !signature.stderr.includes('Sealed Resources=none')
    ) {
      throw new Error('Desktop development branding requires the unsealed npm Electron runtime');
    }
    brandDevelopmentBundle(source);
    registerDevelopmentBundle(source);
    return binary;
  }
  const identity = readFileSync(identityFile, 'utf8').trim().toUpperCase();
  const identities = execFileSync(
    '/usr/bin/security',
    ['find-identity', '-v', '-p', 'codesigning'],
    { encoding: 'utf8' }
  );
  if (
    !/^[A-F0-9]{40}$/u.test(identity) ||
    !identities.includes(identity + ' "Apple Development:')
  ) {
    throw new Error('Configured macOS development signing identity is unavailable');
  }

  const identifier =
    'com.keeco.desktop.dev.' +
    createHash('sha256').update(process.cwd()).digest('hex').slice(0, 16);
  const version = execFileSync(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleVersion', 'raw', join(source, 'Contents/Info.plist')],
    { encoding: 'utf8' }
  ).trim();
  // A new runtime gets its own directory so publishing it cannot mutate an executing bundle.
  const digest = createHash('sha256')
    .update(readFileSync(binary))
    .update(version)
    .update(identity)
    .update(readFileSync(new URL(import.meta.url)))
    .digest('hex');
  const cache = resolve('.local/dev-macos-runtime');
  const bundle = join(cache, digest, 'KeeCo.app');
  const verify = (app: string) =>
    execFileSync('/usr/bin/codesign', [
      '--verify',
      '--strict',
      '--deep',
      '-R=identifier "' + identifier + '" and certificate leaf = H"' + identity + '"',
      app
    ]);
  if (!existsSync(bundle)) {
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(cache, '.signing-'));
    try {
      const candidate = join(staging, 'KeeCo.app');
      execFileSync('/usr/bin/ditto', [source, candidate]);
      brandDevelopmentBundle(candidate);
      execFileSync('/usr/bin/plutil', [
        '-replace',
        'CFBundleIdentifier',
        '-string',
        identifier,
        join(candidate, 'Contents/Info.plist')
      ]);
      const { default: signMacCode } = await import('./release/mac-code-sign.cjs');
      await signMacCode({
        app: candidate,
        identity,
        platform: 'darwin',
        version,
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        optionsForFile: () => ({ timestamp: 'none' })
      });
      verify(candidate);
      try {
        renameSync(staging, dirname(bundle));
      } catch (error) {
        if (!existsSync(bundle)) throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  verify(bundle);
  registerDevelopmentBundle(bundle);
  return join(bundle, 'Contents/MacOS/Electron');
}

async function prepareWindowsRuntime(binary: string): Promise<string> {
  // Keep electron.exe for Electron's development-mode detection. Windows reads its version resources.
  const source = dirname(binary);
  const version = readFileSync(join(source, 'version'), 'utf8').trim();
  const iconPath = resolve('apps/desktop/resources/icons/keeco-tray.ico');
  const versionStrings = { FileDescription: 'KeeCo', ProductName: 'KeeCo', CompanyName: 'KeeCo' };
  const hash = createHash('sha256').update(version).update(JSON.stringify(versionStrings));
  hash.update(readFileSync(iconPath));
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  const cache = resolve('node_modules/.cache/keeco-win');
  const runtime = join(cache, hash.digest('hex').slice(0, 16));
  const executable = join(runtime, basename(binary));
  if (existsSync(executable)) return executable;

  const { editWindowsResources } = await import('app-builder-lib/out/util/resEdit.js');
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, '.building-'));
  try {
    cpSync(source, staging, { recursive: true });
    await editWindowsResources({
      file: join(staging, basename(binary)),
      fileVersion: version,
      productVersion: version,
      versionStrings,
      iconPath
    });
    try {
      renameSync(staging, runtime);
    } catch (error) {
      if (!existsSync(executable)) throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return executable;
}

function brandDevelopmentBundle(bundle: string): void {
  const plist = join(bundle, 'Contents/Info.plist');
  // macOS ignores the localized name when the base display name differs from the .app filename.
  const baseName = basename(bundle, '.app');
  if (baseName !== 'KeeCo') {
    writeFileSync(
      join(bundle, 'Contents/Resources/InfoPlist.strings'),
      '"CFBundleName" = "KeeCo";\n"CFBundleDisplayName" = "KeeCo";\n'
    );
  }
  const calendarUsage = 'KeeCo 按你的要求查看、新建和修改日程。';
  const reminderUsage = 'KeeCo 按你的要求查看、新建和完成提醒事项。';
  for (const [key, value] of Object.entries({
    CFBundleName: 'KeeCo',
    CFBundleDisplayName: baseName,
    NSCalendarsUsageDescription: calendarUsage,
    NSCalendarsFullAccessUsageDescription: calendarUsage,
    NSRemindersUsageDescription: reminderUsage,
    NSRemindersFullAccessUsageDescription: reminderUsage,
    NSContactsUsageDescription: 'KeeCo 按你的要求查找、新建和修改联系人。'
  })) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  }
}

function registerDevelopmentBundle(bundle: string): void {
  execFileSync(
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    ['-f', bundle]
  );
}

export function prepareDevNativeHelpers(root = process.cwd()): void {
  const native = resolve(root, 'apps/desktop/native');
  if (process.platform === 'win32') {
    const dir = join(native, 'computer-use-windows');
    const sources = readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isFile() && item.name.endsWith('.cs'))
      .map((item) => join(dir, item.name))
      .sort();
    prepareHelper(root, 'computer-use.exe', 'build-computer-windows.mjs', sources);
  } else if (process.platform === 'darwin') {
    for (const name of ['system-records', 'computer-use']) {
      prepareHelper(
        root,
        name,
        'build-desktop-helper.mjs',
        [join(native, `${name}.swift`), join(native, `${name}-info.plist`)],
        [process.arch, name]
      );
    }
  }
}

function prepareHelper(
  root: string,
  name: string,
  script: string,
  sources: string[],
  args: string[] = []
) {
  const builder = realpathSync(resolve(root, 'scripts/release', script));
  const output = resolve(root, `apps/desktop/dist/native/${name}`);
  const stamp = `${output}.sha256`;
  const digest = createHash('sha256').update(process.arch);
  for (const file of [...sources, builder]) digest.update(readFileSync(file));
  const expected = digest.digest('hex');
  if (existsSync(output) && existsSync(stamp) && readFileSync(stamp, 'utf8') === expected) return;
  mkdirSync(dirname(output), { recursive: true });
  const pending = `${output}.building${process.platform === 'win32' ? '.exe' : ''}`;
  try {
    execFileSync(process.execPath, [builder, pending, ...args], {
      stdio: 'inherit',
      windowsHide: true
    });
    renameSync(pending, output);
    writeFileSync(stamp, expected);
  } finally {
    rmSync(pending, { force: true });
  }
}
