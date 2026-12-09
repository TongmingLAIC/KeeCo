import { type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  realpathSync,
  readdirSync,
  watch,
  type FSWatcher
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { checkoutProfile } from './checkout-profile.js';
import { configPath, loadConfig, selectApplicationStorage } from '@keeco/config';
import { DevelopmentBuildGate } from './dev-build-gate.js';
import { developmentAssetChange } from './dev-asset-change.js';
import { prepareDevDesktopRuntime, prepareDevSystemCalendar } from './dev-desktop-runtime.js';
import {
  assertDevelopmentPortAvailable,
  stopDevelopmentProcess,
  spawnDevelopmentProcess as spawn
} from './dev-process.js';

const { positionals, values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { config: { type: 'string' }, 'self-development': { type: 'boolean' } }
});
const mode = positionals[0] ?? 'desktop';
if (
  positionals.length > 1 ||
  !['desktop', 'web', 'both'].includes(mode) ||
  (values.config !== undefined && values['self-development'])
)
  throw new Error(
    'Usage: npm run dev [desktop|web|both] [-- --config <file> | --self-development]'
  );
const browserRequested = mode === 'web' || mode === 'both';
const filename = values['self-development']
  ? join(checkoutProfile(realpathSync('.')), 'config.yaml')
  : configPath(values.config === undefined ? [] : ['--config', values.config]);
const config = await loadConfig(filename);
// Profile guidance precedes the unified storage gate: a freshly prepared Web
// template has neither a database nor a data root yet, and the operator must
// be told to configure PostgreSQL instead of hitting engine inference.
const desktopLocal = !!config.personal?.dataRoot;
if (!desktopLocal && (!values.config || mode === 'desktop' || mode === 'both'))
  throw new Error(
    'Local development requires a personal SQLite data root. To use PostgreSQL, select its Web configuration explicitly with npm run dev web -- --config <file>.'
  );
if (!desktopLocal && !config.database)
  throw new Error('Configure an independent PostgreSQL database before starting Web development.');
if (desktopLocal && config.database)
  throw new Error('Local desktop development must not configure a cloud database');
// Fail fast on engine/location mismatches before any child process starts.
selectApplicationStorage(config);
if (
  desktopLocal &&
  realpathSync(filename) !== realpathSync(join(config.personal!.dataRoot!, 'config.yaml'))
) {
  throw new Error(
    'Desktop development config must be the data root config.yaml (or a symlink to it)'
  );
}
// Check before spawning watchers or expensive documentation builds. A failed
// second launch must not look like a successful build waiting indefinitely.
if (config.dev?.ui || browserRequested) {
  await assertDevelopmentPortAvailable(config.dev?.ui?.upstream ?? 'http://127.0.0.1:5173');
}
// The stock Electron binary is spawned unchanged. Windows taskbar identity for
// development is anchored by the `KeeCo (Dev)` Start Menu shortcut's
// System.AppUserModel.ID, registered once by `npm run setup:dev-shell`; the
// dev host then declares the matching AppUserModelId in apps/desktop/src/main.ts.
// Renaming or resource-editing electron.exe is not an option: it flips
// Electron's app.isPackaged detection and every packaged-mode branch with it.
const electronBinary = desktopLocal
  ? await prepareDevDesktopRuntime(createRequire(import.meta.url)('electron') as string)
  : null;
const children: ChildProcess[] = [];
const assetWatchers: FSWatcher[] = [];
let docsRebuild: ReturnType<typeof setTimeout> | undefined;
let stopping = false;
const stop = (code: number) => {
  if (stopping) return;
  stopping = true;
  console.log(`[dev] Stopping development services (exit ${code}).`);
  buildGate.dispose();
  clearTimeout(docsRebuild);
  for (const watcher of assetWatchers) watcher.close();
  process.exitCode = code;
  for (const child of children) stopDevelopmentProcess(child);
};
// Windows resolves `npm` to npm.cmd, which Node only spawns through a shell.
const windowsShell = process.platform === 'win32';
function startClient() {
  const child = spawn('npm', ['run', 'dev', '--workspace', '@keeco/client'], {
    stdio: 'inherit',
    shell: windowsShell,
    env: { ...process.env, KEECO_DEV_API_CONFIG: filename }
  });
  children.push(child);
  child.once('error', () => stop(1));
  child.once('exit', (code) => {
    if (!stopping) stop(code ?? 1);
  });
}
process.once('SIGINT', () => stop(0));
process.once('SIGTERM', () => stop(0));
let api: ChildProcess | undefined;
let restartingApi = false;
let apiFailures = 0;
let browserOpened = false;
const buildGate = new DevelopmentBuildGate(() => {
  if (stopping || restartingApi) return;
  if (!api) {
    startApi();
    return;
  }
  console.log('[dev] Build complete; restarting API from the current workspace.');
  restartingApi = true;
  const previous = api;
  stopDevelopmentProcess(previous);
});
function startApi() {
  if (stopping || !buildGate.canStart) return;
  if (desktopLocal) {
    prepareDevSystemCalendar();
    copyFileSync('apps/desktop/src/preload.cjs', 'apps/desktop/dist/preload.cjs');
  }
  const localBrowser = desktopLocal && browserRequested;
  const protectStartup = desktopLocal && (process.platform === 'darwin' || localBrowser);
  // The desktop host runs sandboxed renderers by design. Stray user-level
  // ELECTRON_DISABLE_SANDBOX together with ELECTRON_GET_USE_PROXY makes the
  // Electron binary crash with an access violation at startup on Windows, and
  // the sandbox override contradicts the host either way — never pass them on.
  // ELECTRON_RUN_AS_NODE from Electron-based terminals (VS Code, ZCode) turns
  // the host into a plain Node process, so it never reaches the host either;
  // the backend supervisor already strips it for its own child.
  const hostEnv = { ...process.env };
  delete hostEnv.ELECTRON_DISABLE_SANDBOX;
  delete hostEnv.ELECTRON_GET_USE_PROXY;
  delete hostEnv.ELECTRON_RUN_AS_NODE;
  // Chromium maps Linux desktop names it does not recognize (Nde, Deepin, …)
  // to the basic_text safeStorage backend, which the vault rejects as no
  // keychain and the backend then exits with secret_key_unsupported. Select
  // the Secret Service explicitly unless the session names a KDE family
  // desktop, which picks kwallet on its own; without a reachable Secret
  // Service the request falls back and the vault still fails closed.
  const linuxKeychainSwitch =
    process.platform === 'linux' && !/KDE/i.test(hostEnv.XDG_CURRENT_DESKTOP ?? '');
  api = desktopLocal
    ? spawn(
        electronBinary!,
        [
          resolve('apps/desktop'),
          // Dev-only CDP port: lets tooling attach to the Electron renderer for
          // live layout/pointer diagnostics (e.g. the palette flyout).
          '--remote-debugging-port=9333',
          ...(linuxKeychainSwitch ? ['--password-store=gnome-libsecret'] : []),
          ...(localBrowser ? [browserOpened ? '--dev-browser=resume' : '--dev-browser=open'] : []),
          ...(mode === 'both' ? ['--with-desktop-window'] : []),
          `--user-data-dir=${join(config.personal!.dataRoot!, 'desktop-profile')}`,
          '--data-root',
          config.personal!.dataRoot!,
          '--node-binary',
          process.execPath
        ],
        { stdio: ['inherit', protectStartup ? 'pipe' : 'inherit', 'inherit'], env: hostEnv }
      )
    : spawn(process.execPath, ['apps/api/dist/index.js', '--config', filename], {
        stdio: 'inherit'
      });
  const child = api;
  let keychainUnavailable = false;
  if (protectStartup && child.stdout) {
    buildGate.holdHostStartup();
    child.stdout.pipe(process.stdout, { end: false });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (api !== child) return;
      if (line === '[desktop-host] browser_opened') browserOpened = true;
      if (line === '[desktop-host] host_fatal host_key_unavailable') {
        keychainUnavailable = true;
        console.error('[dev] Keychain unavailable. Restart the development service to retry.');
        return;
      }
      if (
        line === '[desktop-host] backend_ready' ||
        line.startsWith('[desktop-host] host_fatal ')
      ) {
        buildGate.finishHostStartup();
      }
    });
  }
  children.push(child);
  child.once('error', () => stop(1));
  child.once('exit', (code) => {
    children.splice(children.indexOf(child), 1);
    api = undefined;
    if (protectStartup && !keychainUnavailable) buildGate.finishHostStartup(false);
    if (stopping || keychainUnavailable) return;
    if (restartingApi) {
      restartingApi = false;
      // A new compilation may have begun while the old API was shutting down.
      // In that case the next successful completion will start the replacement.
      startApi();
    } else {
      apiFailures += 1;
      console.error(
        `[dev] API exited (${code}); ${apiFailures < 3 ? 'retrying completed build' : 'waiting for the next successful build'}.`
      );
      if (apiFailures < 3) buildGate.requestRestart();
    }
  });
}
// Observe tsc's completed-build boundary, not filesystem writes. Pin the output
// language and disable terminal formatting so the status parser is deterministic.
// Windows fires an fs event whenever a watched file is merely read (last-access
// updates), and each false completion here restarts the desktop host through
// the build gate; poll-based file watching compares mtime instead.
const compiler = spawn(
  process.execPath,
  [
    'node_modules/typescript/bin/tsc',
    '-b',
    '--watch',
    '--preserveWatchOutput',
    '--pretty',
    'false',
    '--locale',
    'en',
    ...(process.platform === 'win32' ? ['--watchFile', 'PriorityPollingInterval'] : [])
  ],
  { stdio: ['inherit', 'pipe', 'inherit'] }
);
children.push(compiler);
compiler.stdout!.pipe(process.stdout);
createInterface({ input: compiler.stdout! }).on('line', (line) => {
  if (/Found 0 errors\. Watching for file changes\./.test(line)) apiFailures = 0;
  buildGate.compilerLine(line);
});
compiler.once('error', () => stop(1));
compiler.once('exit', (code) => {
  if (!stopping) stop(code ?? 1);
});
// The compiler cannot see Skills loaded through fs.readFileSync.
// Restart the same workspace API when these runtime instructions change.
const developmentRoot = 'packages/plugins/src/modules/authoring';
const automationSkills = 'packages/automation/skills';
assetWatchers.push(
  watch(
    automationSkills,
    { recursive: true },
    developmentAssetChange(automationSkills, () => buildGate.requestRestart())
  )
);
if (desktopLocal) {
  for (const path of [
    'apps/desktop/src/preload.cjs',
    'apps/desktop/native',
    'scripts/release/build-system-calendar.mjs'
  ]) {
    assetWatchers.push(
      watch(
        path,
        developmentAssetChange(path, () => buildGate.requestRestart())
      )
    );
  }
}
for (const entry of readdirSync(developmentRoot, { withFileTypes: true })) {
  const skills = join(developmentRoot, entry.name, 'skills');
  if (!entry.isDirectory() || !existsSync(skills)) continue;
  assetWatchers.push(
    watch(
      skills,
      { recursive: true },
      developmentAssetChange(skills, () => buildGate.requestRestart())
    )
  );
}
// Single-port development: when dev.ui is configured the gateway proxies the
// client dev server, so this script owns its lifecycle too. Do not also run
// `npm run dev:client` separately in that mode — the port is already taken.
if (config.dev?.ui || browserRequested) {
  startClient();
  // Serve the current workspace documentation through the authenticated API.
  // Serialize builds so rapid edits cannot race when writing the static bundle.
  let buildingDocs = false;
  let docsDirty = false;
  const buildDocs = () => {
    if (stopping) return;
    if (buildingDocs) {
      docsDirty = true;
      return;
    }
    buildingDocs = true;
    docsDirty = false;
    const child = spawn('npm', ['run', 'build:docs'], {
      stdio: 'inherit',
      shell: windowsShell
    });
    children.push(child);
    child.once('error', () => stop(1));
    child.once('exit', (code) => {
      children.splice(children.indexOf(child), 1);
      buildingDocs = false;
      if (code && !stopping) console.error('Documentation build failed; see diagnostics above.');
      if (docsDirty) buildDocs();
    });
  };
  // The docs build itself reads src/documentation; access-time notifications
  // from those reads must not schedule echo rebuilds, so compare content.
  const documentationParts = ['.docusaurus', 'node_modules', 'build'];
  const documentationChanged = developmentAssetChange(
    'src/documentation',
    () => {
      clearTimeout(docsRebuild);
      docsRebuild = setTimeout(buildDocs, 300);
    },
    documentationParts
  );
  assetWatchers.push(
    watch('src/documentation', { recursive: true }, (_event, filename) => {
      if (!filename || filename.split(/[\\/]/).some((part) => documentationParts.includes(part)))
        return;
      documentationChanged();
    })
  );
  buildDocs();
}
