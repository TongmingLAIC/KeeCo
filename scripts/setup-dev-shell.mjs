import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRAND = 'KeeCo';
// The Windows taskbar button labels itself from the exe's version resource:
// FileDescription is the fallback text when no shortcut carries an AUMI.
const VERSION_STRING_KEYS = ['FileDescription', 'ProductName'];

/** Pure plan for the development shell: what to copy and which rcedit arguments to run. */
export function planDevShell({ electronExe, outputExe, icon, rceditExe }) {
  return {
    copyFrom: electronExe,
    copyTo: outputExe,
    args: [
      outputExe,
      '--set-icon',
      icon,
      ...VERSION_STRING_KEYS.flatMap((key) => ['--set-version-string', key, BRAND])
    ],
    rceditExe
  };
}

/** Resolve rcedit: electron-winstaller vendors a copy; electron-builder caches one after a package run. */
export function locateRcedit(
  root = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  cacheDir = process.env.ELECTRON_BUILDER_CACHE ??
    join(process.env.LOCALAPPDATA ?? '', 'electron-builder', 'Cache')
) {
  const vendor = join(root, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe');
  if (existsSync(vendor)) return vendor;
  if (cacheDir && existsSync(cacheDir)) {
    for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.toLowerCase().startsWith('wincodesign')) continue;
      for (const file of readdirSync(join(cacheDir, entry.name))) {
        if (file.toLowerCase().startsWith('rcedit') && file.toLowerCase().endsWith('.exe'))
          return join(cacheDir, entry.name, file);
      }
    }
  }
  return null;
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const require = createRequire(import.meta.url);
  const electronExe = resolve(require('electron'));
  const icon = resolve(root, 'apps/desktop/resources/icons/keeco-tray.ico');
  if (!existsSync(electronExe))
    throw new Error(
      `The Electron runtime binary is missing at ${electronExe}. Run "npm install" (and "node node_modules/electron/install.js" if the postinstall was skipped) first.`
    );
  if (!existsSync(icon)) throw new Error(`The development icon is missing at ${icon}.`);
  const rceditExe = locateRcedit(root);
  if (!rceditExe)
    throw new Error(
      'rcedit.exe was not found (looked in node_modules/electron-winstaller/vendor and the electron-builder cache). Run "npm run desktop:package -- --dir" once to populate the cache, then retry.'
    );
  const outputExe = join(dirname(electronExe), 'KeeCo-dev.exe');
  const plan = planDevShell({ electronExe, outputExe, icon, rceditExe });
  if (dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  try {
    copyFileSync(plan.copyFrom, plan.copyTo);
  } catch (error) {
    if (error.code === 'EBUSY' || error.code === 'EPERM')
      throw new Error(`${plan.copyTo} is locked. Stop the running development host and retry.`, {
        cause: error
      });
    throw error;
  }
  execFileSync(plan.rceditExe, plan.args, { encoding: 'utf8' });
  console.log(`[setup-dev-shell] Branded ${plan.copyTo}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
