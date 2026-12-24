#!/usr/bin/env node
// Build from the current workspace without touching its install or personal data.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import yaml from 'js-yaml';
import semver from 'semver';
import { buildPackageManifest } from './manifest.mjs';
import { buildDesktopHelper, buildSystemCalendar } from './build-system-calendar.mjs';
import { buildWindowsComputer } from './build-computer-windows.mjs';
import { readDefaultEnterprise } from './client-config.mjs';
import { stageRelease } from './stage.mjs';
import { configureWindowsInstaller } from './windows-installer.mjs';
import { assertMacSigning } from './mac-signing.mjs';
import { configureMacStore, requireMacStoreSigning } from './mac-store.mjs';
import {
  downloadPublisherSchema,
  macStoreConfigSchema,
  macStoreManifestUrl
} from '../../packages/contracts/src/download-publisher.ts';
import { isDesktopVersion } from '../../apps/desktop/src/version.ts';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const hash = (data) => createHash('sha256').update(data).digest('hex');
const posix = (path) => path.split(sep).join('/');

// Windows extraction and installation prefixes consume the rest of the 260-character path limit.
export const MAX_STAGED_PATH_LENGTH = 140;
// The renderer build in dist/client already carries these files.
const rendererSource = /^packages\/plugins\/src\/(?:.+\/)?client\//;
const consoleRelease =
  /(?:^|\/)(?:packages\/plugins|node_modules\/@keeco\/plugins)\/(?:releases\/consoles|(?:src\/modules|dist\/(?:modules|releases))\/(?:tenant-console|platform-console|console-ui))(?:\/|$)|\.keeco-console$/;

export function stagePlanViolations(plan) {
  const violations = [];
  for (const part of ['runtime', 'backend']) {
    for (const { path } of plan[part].files) {
      if (path.length > MAX_STAGED_PATH_LENGTH)
        violations.push(`${part}/${path}: longer than ${MAX_STAGED_PATH_LENGTH} characters`);
      if (part !== 'backend') continue;
      if (/(?:^|\/)node_modules\/.*\.(?:map|pdb)$/i.test(path))
        violations.push(`${part}/${path}: dependency debug file`);
      if (rendererSource.test(path)) violations.push(`${part}/${path}: renderer-only source`);
      if (consoleRelease.test(path))
        violations.push(`${part}/${path}: separately released console`);
    }
  }
  return violations;
}

function run(command, args, cwd = repo, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: false });
  if (result.error || result.status !== 0)
    throw new Error(`${command} failed (${result.status}): ${result.error ?? ''}`);
}
function runNpm(args, cwd = repo) {
  // Windows ships npm only as a `npm.cmd` shell shim, which spawn() cannot start
  // without a shell. Run the npm beside the current Node through its JS entry,
  // the same one the scoped install selects.
  const cli =
    process.platform === 'win32' &&
    join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  run(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, cwd);
}
async function json(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
}
async function files(root) {
  const result = [];
  for (const item of await readdir(root, { withFileTypes: true })) {
    const path = join(root, item.name);
    if (item.isSymbolicLink()) throw new Error(`Unexpected symlink: ${path}`);
    if (item.isDirectory()) result.push(...(await files(path)));
    else if (item.isFile()) result.push(path);
    else throw new Error(`Unsupported entry: ${path}`);
  }
  return result;
}

// NSIS cannot preserve npm workspace symlinks. Small ESM forwarding modules
// preserve the original module URL (workers, migrations and skills use it),
// singleton identity, named/default live exports, and the original workspace
// layout. No user-machine paths or alternate module resolver are embedded.
export async function materializeWorkspaceLinks(root, lock) {
  for (const [link, entry] of Object.entries(lock.packages)) {
    if (!entry.link || !link.startsWith('node_modules/')) continue;
    const destination = join(root, link);
    if (!existsSync(destination)) continue;
    const source = join(root, entry.resolved);
    if ((await realpath(destination)) !== (await realpath(source)))
      throw new Error(`Unexpected workspace link: ${link}`);
    await rm(destination);
    await mkdir(destination, { recursive: true });
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    if (manifest.type !== 'module') throw new Error(`Workspace must be ESM: ${manifest.name}`);
    await json(join(destination, 'package.json'), manifest);
    const declaredFiles = new Set(manifest.files ?? []);
    for (const path of await files(source)) {
      const rel = relative(source, path);
      if (rel === 'package.json' || rel.split(sep).includes('node_modules')) continue;
      const isJavaScript = /\.(js|mjs)$/.test(rel);
      // Asset exports resolve inside this materialized package, as do their sibling files.
      const isAsset =
        // Compiled modules resolve their own package through this copy too.
        // Keep all sibling assets of released manifests (templates, skill references).
        posix(rel).startsWith('dist/releases/') ||
        rel.endsWith('.json') ||
        ['keeco.yaml', 'icon.svg', 'SKILL.md'].includes(basename(rel)) ||
        declaredFiles.has(posix(rel));
      if (!isJavaScript && !isAsset) continue;
      const target = join(destination, rel);
      await mkdir(dirname(target), { recursive: true });
      if (!isJavaScript) {
        await copyFile(path, target);
        continue;
      }
      const text = await readFile(path, 'utf8');
      const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const hasDefault = ast.statements.some(
        (statement) =>
          ts.isExportAssignment(statement) ||
          statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ||
          (ts.isExportDeclaration(statement) &&
            statement.exportClause &&
            ts.isNamedExports(statement.exportClause) &&
            statement.exportClause.elements.some((e) => e.name.text === 'default'))
      );
      const specifier = JSON.stringify(posix(relative(dirname(target), path)));
      await writeFile(
        target,
        `export * from ${specifier};\n${hasDefault ? `export { default } from ${specifier};\n` : ''}`
      );
    }
  }
}

async function prepareBackend(destination, platform, arch) {
  const lock = JSON.parse(await readFile(join(repo, 'package-lock.json'), 'utf8'));
  const tracked = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: repo, encoding: 'utf8' }
  );
  if (tracked.status !== 0) throw new Error('Cannot inventory tracked runtime inputs');
  const roots = [
    'apps/api/',
    'apps/cli/',
    'packages/',
    'vendor/',
    'migrations/',
    'migrations-sqlite/'
  ];
  for (const path of tracked.stdout.split('\0')) {
    if (
      !path ||
      rendererSource.test(path) ||
      consoleRelease.test(path) ||
      !existsSync(join(repo, path))
    )
      continue;
    const packageManifest =
      Object.hasOwn(lock.packages, dirname(path)) && path.endsWith('/package.json');
    if (
      !packageManifest &&
      !['package.json', 'package-lock.json'].includes(path) &&
      !path.startsWith('vendor/') &&
      !(roots.some((root) => path.startsWith(root)) && !/\.(tsx?|map|tsbuildinfo)$/.test(path))
    )
      continue;
    if (/(^|\/)\.env|\.(pem|key|p12|pfx)$/.test(path))
      throw new Error(`Private material refused: ${path}`);
    const target = join(destination, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repo, path), target);
  }
  // Compiled JS + declared assets in their physical workspace paths.
  for (const path of Object.keys(lock.packages)) {
    if (!path || path.startsWith('node_modules/') || path.includes('/node_modules/')) continue;
    if (!roots.some((root) => `${path}/`.startsWith(root))) continue;
    const dist = join(repo, path, 'dist');
    if (existsSync(dist))
      await cp(dist, join(destination, path, 'dist'), {
        recursive: true,
        filter: (p) =>
          !/\.(map|tsbuildinfo)$/.test(p) &&
          !p.endsWith('.d.ts') &&
          !consoleRelease.test(posix(relative(repo, p)))
      });
  }
  // The scoped clean install reads the unchanged lockfile, never the developer's
  // node_modules. Target prebuilds are selected by npm's os/cpu options.
  const npm = await realpath(
    join(
      dirname(process.execPath),
      process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : 'npm'
    )
  );
  run(
    process.execPath,
    [
      npm,
      'ci',
      '--install-links',
      '--omit=dev',
      '--ignore-scripts',
      '--bin-links=false',
      '--no-audit',
      '--no-fund',
      '--workspace=apps/api',
      '--workspace=apps/cli',
      '--include-workspace-root=false',
      `--os=${platform}`,
      `--cpu=${arch}`
    ],
    destination
  );
  await materializeWorkspaceLinks(destination, lock);
  // electron-builder deliberately ignores these empty/OS metadata files.
  // Remove them before hashing so the package must match the plan exactly.
  for (const path of await files(destination)) {
    // The same files the stage plan refuses under node_modules.
    const dependencyDebugFile =
      relative(destination, path).split(sep).includes('node_modules') &&
      /\.(?:map|pdb)$/i.test(path);
    if (dependencyDebugFile || ['.gitkeep', '.DS_Store'].includes(basename(path))) await rm(path);
  }
  // esbuild's JS launcher normally creates this during postinstall. Select the
  // pinned target binary directly; never execute a foreign-platform installer.
  const esbuildDir = join(destination, 'node_modules/esbuild');
  const terminalPrebuilds = join(destination, 'node_modules/node-pty/prebuilds');
  // node-pty ships all platforms in one tarball. Keep only the requested ABI.
  for (const entry of await readdir(terminalPrebuilds)) {
    if (entry !== `${platform}-${arch}`)
      await rm(join(terminalPrebuilds, entry), { recursive: true });
  }
  const terminalNative = join(terminalPrebuilds, `${platform}-${arch}`);
  if (platform === 'linux' && !existsSync(terminalNative)) {
    const source = dirname(terminalPrebuilds);
    run(process.execPath, [join(repo, 'node_modules/node-gyp/bin/node-gyp.js'), 'rebuild'], source);
    await mkdir(terminalNative);
    await copyFile(join(source, 'build/Release/pty.node'), join(terminalNative, 'pty.node'));
    await rm(join(source, 'build'), { recursive: true });
  }
  if (!existsSync(terminalNative))
    throw new Error(`Missing target terminal runtime: ${platform}-${arch}`);
  if (platform === 'darwin') await chmod(join(terminalNative, 'spawn-helper'), 0o755);
  if (existsSync(esbuildDir)) {
    const executable = platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild';
    const from = join(destination, `node_modules/@esbuild/${platform}-${arch}`, executable);
    if (!existsSync(from)) throw new Error(`Missing target esbuild: ${platform}-${arch}`);
    await copyFile(from, join(esbuildDir, 'bin', 'esbuild'));
    await chmod(join(esbuildDir, 'bin', 'esbuild'), 0o755);
  }
}

async function prepareNode(root, cache, platform, arch) {
  const pin = JSON.parse(
    await readFile(new URL('./desktop-runtime.json', import.meta.url), 'utf8')
  );
  const archive = pin.archives[`${platform}-${arch}`];
  if (!archive) throw new Error(`Unsupported target ${platform}-${arch}`);
  await mkdir(cache, { recursive: true });
  const download = join(cache, archive.file);
  if (!existsSync(download)) {
    run('curl', [
      '--fail',
      '--location',
      '--retry',
      '3',
      '--output',
      `${download}.part`,
      `https://nodejs.org/dist/v${pin.version}/${archive.file}`
    ]);
    const { rename } = await import('node:fs/promises');
    await rename(`${download}.part`, download);
  }
  if (hash(await readFile(download)) !== archive.sha256)
    throw new Error('Node archive SHA-256 mismatch');
  const unpack = join(root, 'unpack');
  await mkdir(unpack, { recursive: true });
  if (platform === 'win32') run('unzip', ['-q', download, '-d', unpack]);
  else run('tar', ['-xzf', download, '-C', unpack]);
  const name = archive.file.replace(/\.(tar\.gz|zip)$/, '');
  const nodeRoot = join(root, 'node');
  const binary = platform === 'win32' ? 'node.exe' : 'bin/node';
  await mkdir(dirname(join(nodeRoot, binary)), { recursive: true });
  await copyFile(join(unpack, name, binary), join(nodeRoot, binary));
  await chmod(join(nodeRoot, binary), 0o755);
  if (platform === 'darwin' || platform === 'linux') {
    // Ship the package manager from the same verified Node archive. A GUI-launched
    // desktop process must not rely on a login shell or the developer's npm.
    const npmRoot = 'lib/node_modules/npm';
    await cp(join(unpack, name, npmRoot), join(nodeRoot, npmRoot), { recursive: true });
    await writeFile(
      join(nodeRoot, 'bin/npm'),
      "#!/usr/bin/env node\nrequire('../lib/node_modules/npm/bin/npm-cli.js');\n",
      { mode: 0o755 }
    );
  }
  await copyFile(join(unpack, name, 'LICENSE'), join(nodeRoot, 'LICENSE'));
  await rm(unpack, { recursive: true });
  return archive;
}

export function desktopPublisher({
  version,
  store,
  signed,
  updateConfigPath,
  manualOrigin,
  env = process.env
}) {
  if (manualOrigin && (store || updateConfigPath))
    throw new Error(
      '--manual-publisher-origin requires direct distribution without --update-config'
    );
  if (store && updateConfigPath)
    throw new Error('Mac store apps update through Apple, not a DMG update feed.');
  if (updateConfigPath && !signed) throw new Error('An update-enabled build requires --signed');
  if (store || updateConfigPath) return null;
  return downloadPublisherSchema.parse({
    origin: manualOrigin ?? env.KEECO_UPDATE_ORIGIN ?? 'https://keeco.tlaic.ac.cn',
    channel: semver.prerelease(version) ? 'beta' : 'stable'
  });
}

export async function stageDesktopConfig(resources, work, enterprise) {
  if (!enterprise) return;
  const entry = resources.find(({ to }) => to === 'config.desktop.yaml');
  if (!entry) throw new Error('Missing config.desktop.yaml resource.');
  const template = await readFile(entry.from, 'utf8');
  // First-run bootstrap expands {{port}} and {{dataRoot}} before YAML decoding.
  const fields = Object.entries(enterprise).map(
    ([key, value]) => `  ${key}: ${JSON.stringify(value).replaceAll('{', '\\u007b')}`
  );
  const configured = template.replace(/^personal:$/m, () => `personal:\n${fields.join('\n')}`);
  if (configured === template) throw new Error('Missing personal section in config.desktop.yaml.');
  const path = join(work, entry.to);
  await writeFile(path, configured, { flag: 'wx' });
  entry.from = path;
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    if (index < 0) return fallback;
    const next = args[index + 1];
    if (!next || next.startsWith('--')) throw new Error(`Missing value for --${name}`);
    return next;
  };
  const platform = value('platform', process.platform);
  const arch = value('arch', process.arch);
  const desktopPackage = JSON.parse(
    await readFile(join(repo, 'apps/desktop/package.json'), 'utf8')
  );
  const version = value('version', desktopPackage.version);
  if (
    !['darwin', 'win32', 'linux'].includes(platform) ||
    !['arm64', 'x64'].includes(arch) ||
    !isDesktopVersion(version)
  )
    throw new Error(
      'Expected darwin/win32/linux, arm64/x64 and canonical SemVer (major/minor/patch each 0–999), e.g. 0.0.8-beta'
    );
  const distribution = value('distribution', 'direct');
  if (!['direct', 'mas', 'mas-dev'].includes(distribution))
    throw new Error('Expected --distribution direct, mas or mas-dev.');
  const store = distribution !== 'direct';
  const buildNumber = value('build-number', null);
  if (
    store &&
    (platform !== 'darwin' ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      !/^[1-9]\d{0,8}$/.test(buildNumber ?? ''))
  )
    throw new Error('Mac store builds require darwin, a numeric version and --build-number.');
  const signed = store || args.includes('--signed');
  const pkg = args.includes('--pkg');
  if (pkg && (platform !== 'darwin' || store || !signed))
    throw new Error('--pkg requires a signed direct macOS build');
  if (platform === 'linux' && (process.platform !== 'linux' || process.arch !== arch || signed))
    throw new Error('Build AppImage and deb on matching Linux hardware without --signed');
  const updateConfigPath = value(
    'update-config',
    signed && !store ? process.env.KEECO_UPDATE_CONFIG : null
  );
  const manualPublisher = desktopPublisher({
    version,
    store,
    signed,
    updateConfigPath,
    manualOrigin: value('manual-publisher-origin', null)
  });
  const desktopConfig = yaml.load(
    await readFile(join(repo, 'apps/desktop/electron-builder.yml'), 'utf8')
  );
  const storeSigning = store
    ? await requireMacStoreSigning({
        appId: desktopConfig.appId,
        profilePath: value('provisioning-profile', null),
        development: distribution === 'mas-dev'
      })
    : null;
  if (signed && platform === 'darwin' && !store) assertMacSigning();
  const target = `${platform}-${arch}`;
  const work = resolve(
    value(
      'work',
      join(
        repo,
        '.local/desktop-release',
        version,
        store ? `${target}-${distribution}-${buildNumber}` : target
      )
    )
  );
  if (existsSync(work))
    throw new Error(`Build directory already exists; choose a new --work: ${work}`);
  const defaultEnterprise = await readDefaultEnterprise();
  await mkdir(work, { recursive: true });
  if (!args.includes('--skip-build')) {
    runNpm(['run', 'build:server']);
    runNpm(['run', 'build:client']);
  }
  await copyFile(
    join(repo, 'apps/desktop/src/preload.cjs'),
    join(repo, 'apps/desktop/dist/preload.cjs')
  );
  const inputs = join(work, 'inputs');
  await mkdir(inputs, { recursive: true });
  const runtime = await prepareNode(
    inputs,
    join(repo, '.local/desktop-release/downloads'),
    platform,
    arch
  );
  const backend = join(inputs, 'backend');
  await prepareBackend(backend, platform, arch);
  const plan = { platform, arch };
  for (const [part, root] of [
    ['runtime', join(inputs, 'node')],
    ['backend', backend]
  ]) {
    const manifest = await buildPackageManifest(root, { platform, arch, version });
    plan[part] = { root, files: manifest.files };
  }
  await json(join(work, 'stage-plan.json'), plan);
  const violations = stagePlanViolations(plan);
  if (violations.length)
    throw new Error(
      `Stage plan refused (${violations.length} violations):\n${violations.slice(0, 20).join('\n')}`
    );
  const staging = join(work, 'staging');
  await stageRelease({ plan, output: staging });
  const config = desktopConfig;
  // Development caches may contain helpers for a different platform or distribution.
  config.files.push('!dist/native/**/*');
  config.extraResources = config.extraResources.map((entry) => ({
    ...entry,
    from: entry.from.startsWith('staging/')
      ? join(staging, entry.from.slice(8))
      : resolve(repo, 'apps/desktop', entry.from)
  }));
  await stageDesktopConfig(config.extraResources, work, defaultEnterprise);
  if (platform === 'darwin') {
    const calendarHelper = join(work, 'native', 'system-calendar');
    await buildSystemCalendar(calendarHelper, arch);
    config.extraResources.push({ from: calendarHelper, to: 'native/system-calendar' });
    if (!store) {
      const computerHelper = join(work, 'native', 'computer-use');
      await buildDesktopHelper('computer-use', computerHelper, arch);
      config.extraResources.push({ from: computerHelper, to: 'native/computer-use' });
    }
  } else if (platform === 'win32') {
    const computerHelper = join(work, 'native', 'computer-use.exe');
    await buildWindowsComputer(computerHelper);
    config.extraResources.push({ from: computerHelper, to: 'native/computer-use.exe' });
  }
  config.directories = {
    output: join(work, 'release'),
    buildResources: join(repo, 'apps/desktop/build')
  };
  config.icon = join(repo, 'public/keeco.png');
  config.mac.entitlements = join(repo, 'apps/desktop/build/entitlements.mac.plist');
  config.mac.entitlementsInherit = config.mac.entitlements;
  config.extraMetadata = { version, homepage: 'https://keeco.ac.cn/' };
  config.artifactName = 'KeeCo-${version}-${os}-${arch}.${ext}';
  config.npmRebuild = false;
  config.afterPack = join(repo, 'scripts/release/desktop-after-pack.cjs');
  if (signed) {
    config.forceCodeSigning = true;
    if (platform === 'win32') {
      config.win.forceCodeSigning = true;
      // Keep the verified third-party runtime byte-identical through the afterPack digest check.
      config.win.signExts = ['!node.exe', '!esbuild.exe', '!OpenConsole.exe', '!winpty-agent.exe'];
    }
    config.mac.notarize = true;
    if (platform === 'darwin') {
      config.mac.sign = join(repo, 'scripts/release/mac-code-sign.cjs');
      config.afterSign = join(repo, 'scripts/release/desktop-after-sign.cjs');
    }
  } else {
    config.mac.identity = '-'; // ad-hoc integrity only; NOT Developer ID or notarization
    config.win.signExecutable = false;
  }
  // A config's explicit arch array takes precedence over the CLI flags. One
  // staging tree must NEVER be reused under another architecture's Electron.
  config.mac.target = [
    { target: 'dmg', arch: [arch] },
    ...(pkg ? [{ target: 'pkg', arch: [arch] }] : []),
    ...(updateConfigPath ? [{ target: 'zip', arch: [arch] }] : [])
  ];
  config.win.target = [{ target: 'nsis', arch: [arch] }];
  // The legacy makensis bundle only ships an Intel binary for macOS.
  if (platform === 'win32' && process.platform === 'darwin' && process.arch === 'arm64') {
    config.toolsets = { ...config.toolsets, nsis: '1.2.1' };
  }
  if (platform === 'linux') {
    config.linux.target = ['AppImage', 'deb'].map((target) => ({ target, arch: [arch] }));
    config.linux.artifactName = `KeeCo-${version}-linux-${arch}.\${ext}`;
  }
  if (storeSigning)
    configureMacStore(config, { channel: distribution, buildNumber, signing: storeSigning, repo });
  if (manualPublisher) {
    const file = 'desktop-manual-publisher.json';
    await json(join(work, file), manualPublisher);
    config.extraResources.push({ from: join(work, file), to: file });
  }
  let updateChannel = manualPublisher
    ? `${manualPublisher.origin}/downloads/desktop/channels/${manualPublisher.channel}/${platform === 'linux' ? 'linux' : 'downloads'}.json`
    : null;
  if (store) {
    const publisher = macStoreConfigSchema.parse({
      origin: process.env.KEECO_UPDATE_ORIGIN ?? 'https://keeco.tlaic.ac.cn',
      channel: process.env.KEECO_UPDATE_CHANNEL ?? (distribution === 'mas-dev' ? 'beta' : 'stable'),
      build: Number(buildNumber)
    });
    const file = 'desktop-store-publisher.json';
    await json(join(work, file), publisher);
    config.extraResources.push({ from: join(work, file), to: file });
    updateChannel = macStoreManifestUrl(publisher);
  }
  if (updateConfigPath) {
    const { parseUpdateConfig } = await import('../../apps/desktop/dist/update-feed.js');
    const updateConfig = parseUpdateConfig(
      JSON.parse(await readFile(resolve(updateConfigPath), 'utf8')),
      platform,
      arch
    );
    if ((updateConfig.channel === 'stable') !== (semver.prerelease(version) === null))
      throw new Error('Version does not match update channel');
    // Re-serialize only public fields, never copy an operator's file verbatim.
    const publicConfig = {
      schemaVersion: 1,
      feedUrl: updateConfig.feedUrl,
      channel: updateConfig.channel,
      platform,
      arch,
      publicKey: updateConfig.publicKey
    };
    const publicConfigPath = join(work, 'desktop-update.json');
    await json(publicConfigPath, publicConfig);
    config.extraResources.push({ from: publicConfigPath, to: 'desktop-update.json' });
    config.publish = {
      provider: 'generic',
      url: new URL('.', updateConfig.feedUrl).href,
      channel: updateConfig.channel === 'stable' ? 'latest' : 'beta',
      useMultipleRangeRequest: false
    };
    if (platform === 'win32') {
      const publisherName = process.env.KEECO_WINDOWS_PUBLISHER?.trim();
      if (!publisherName)
        throw new Error('KEECO_WINDOWS_PUBLISHER is required for update signature verification');
      config.win.signtoolOptions = { ...config.win.signtoolOptions, publisherName };
    }
    updateChannel = publicConfig.feedUrl;
  }
  if (platform === 'win32') {
    await configureWindowsInstaller(config, work, {
      appHooks: resolve(config.directories.buildResources, config.nsis.include)
    });
  }
  await json(join(work, 'builder.json'), config);
  await json(join(work, 'build-info.json'), {
    version,
    platform,
    arch,
    distribution,
    buildNumber,
    runtime,
    lockSha256: hash(await readFile(join(repo, 'package-lock.json'))),
    sourceCommit: spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8'
    }).stdout.trim(),
    sourceDiffSha256: hash(
      spawnSync(
        'git',
        [
          'diff',
          '--binary',
          'HEAD',
          '--',
          'apps',
          'packages',
          'src',
          'scripts/release',
          'package.json',
          'package-lock.json'
        ],
        { cwd: repo, maxBuffer: 32 * 1024 * 1024 }
      ).stdout
    ),
    signing: store
      ? 'Mac store signing required; full desktop parity and TestFlight installation remain separate acceptance gates'
      : signed
        ? 'publisher signing required; validate installation separately'
        : 'test-only; macOS ad-hoc, Windows unsigned; no notarization',
    updateChannel
  });
  run(
    process.execPath,
    [
      ...(platform === 'win32'
        ? [join(repo, 'scripts/release/windows-nsis.cjs'), work]
        : [join(repo, 'node_modules/electron-builder/out/cli/cli.js')]),
      '--projectDir',
      join(repo, 'apps/desktop'),
      '--config',
      join(work, 'builder.json'),
      platform === 'darwin' ? '--mac' : platform === 'linux' ? '--linux' : '--win',
      `--${arch}`,
      '--publish',
      'never'
    ],
    repo,
    signed ? process.env : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
  );
  if (pkg) {
    const path = join(work, 'release', `KeeCo-${version}-mac-${arch}.pkg`);
    run('pkgutil', ['--check-signature', path]);
    run('xcrun', ['stapler', 'validate', path]);
    run('spctl', ['--assess', '--type', 'install', path]);
  }
  console.log(`Desktop build complete: ${join(work, 'release')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
