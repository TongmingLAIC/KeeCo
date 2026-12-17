import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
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
import { dirname, join, resolve } from 'node:path';

/** A certificate fingerprint is local developer configuration. Never select a release identity. */
export async function prepareDevDesktopRuntime(binary: string): Promise<string> {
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

function brandDevelopmentBundle(bundle: string): void {
  const plist = join(bundle, 'Contents/Info.plist');
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    const value = execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', plist], {
      encoding: 'utf8'
    }).trim();
    if (value !== 'KeeCo')
      execFileSync('/usr/bin/plutil', ['-replace', key, '-string', 'KeeCo', plist]);
  }
  for (const key of ['NSCalendarsUsageDescription', 'NSCalendarsFullAccessUsageDescription']) {
    execFileSync('/usr/bin/plutil', [
      '-replace',
      key,
      '-string',
      'KeeCo 读取你选择的日历，用于整理日程和提醒会议。',
      plist
    ]);
  }
}

function registerDevelopmentBundle(bundle: string): void {
  // Dock reads the Launch Services record, which can still contain Electron
  // even when Info.plist already says KeeCo. Refresh only this bundle.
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
    for (const name of ['system-calendar', 'computer-use']) {
      prepareHelper(
        root,
        name,
        'build-system-calendar.mjs',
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
