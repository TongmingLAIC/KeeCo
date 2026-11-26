#!/usr/bin/env node
// Builds the sealed production-only upstream tree that KeeCo ships for 灵玑•织语.
//
// The recipe is the pinned acquisition of packages/plugins/src/modules/appweave (public commit,
// reviewed patches, frozen install, contracts build) reduced to what the in-process engine loads.
// Before sealing, the copy is neutralized with the upstream packaging rules, so the customer
// identifiers and internal addresses of the upstream development history never ship. A leak scan
// is the last gate: any hit fails the build. See PROVENANCE.md.
//
// Usage: node vendor/appweave/build.mjs      (Node 24, Git and corepack)
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { c as createArchive } from 'tar';

const run = promisify(execFile);
const repository = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const home = join(repository, 'packages/plugins/src/modules/appweave');
const output = join(repository, 'vendor/appweave');
const { PNPM_SPEC, sealUpstream } = await import(pathToFileURL(join(home, 'toolchain.mjs')).href);
const lock = JSON.parse(await readFile(join(home, 'upstream.lock.json'), 'utf8'));

// Upstream's own payload rules (appweave-pack/scripts/lib/payload-rules.mjs at the pinned commit).
// The replacements are case-sensitive and order-sensitive; the scan is the red line that must stay
// at zero hits. The two evolve together.
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.md',
  '.html',
  '.htm',
  '.css',
  '.yaml',
  '.yml',
  '.txt',
  '.map',
  '.sh',
  '.cmd',
  '.ps1',
  '.sql',
  '.toml',
  '.ini',
  '.env',
  '.example'
]);
const TEXT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const LEAK = /yinuo|10\.126\.|sk-or-|sk-tl-/i;
const NEUTRALIZE = [
  [/yinuo_k3_ams/g, 'demo_db'],
  [/yinuo_test/g, 'demo_user'],
  [/3306:yinuo/g, '3306:demo_db'],
  [/_yinuo_/g, '_demo_'],
  [/yinuo/g, 'demo'],
  [/10\.126\.50\.199/g, '192.0.2.10'],
  [/10\.126\.50\.205/g, '192.0.2.20'],
  [/10\.126\./g, '192.0.2.'],
  [/sk-tl-/g, 'sk-demo-'],
  [/sk-or-/g, 'sk-demo-']
];

// The engine runs in the KeeCo process: the upstream web consoles, business materials,
// documentation and build tooling are never loaded.
const DOMAINS = [
  { directory: '', without: '@artifact-trace/console-web' },
  { directory: 'context-model', without: undefined },
  { directory: 'tracer-webapp', without: '@cmg-tracer/web' }
];
const PRUNE_ROOTS = new Set([
  '.github',
  'appweave-pack',
  'build-orchestrator/apps/web',
  'catalog-query-tools',
  'docs',
  'e2e-test',
  'inputs',
  'scripts',
  'tracer-webapp/apps/web'
]);
const PRUNE_DIRECTORIES = new Set(['__pycache__', '__tests__', 'fixtures', 'test', 'tests']);
const PRUNE_FILES = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.tsbuildinfo$|\.DS_Store$/;
// An optional binary package exists once per platform and would tie the archive to the build
// machine. Native files are reported instead: oracledb ships every platform in one package and
// the macOS-only optional fsevents module stays inert elsewhere.
const SINGLE_PLATFORM_BINARY =
  /(?:^|\/)(?:@esbuild\/[^/]+|@rollup\/rollup-[^/]+|@swc\/core-[^/]+|lightningcss-[^/]+|esbuild\/bin)\//;

const environment = {
  PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  HOME: process.env.HOME,
  GIT_TERMINAL_PROMPT: '0',
  COREPACK_ENABLE_PROJECT_SPEC: '0',
  CI: '1'
};
const exec = (file, args, cwd) =>
  run(file, args, { cwd, env: environment, timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
const pnpm = (args, cwd) =>
  process.platform === 'win32'
    ? exec('cmd.exe', ['/d', '/s', '/c', 'corepack', PNPM_SPEC, ...args], cwd)
    : exec(join(dirname(process.execPath), 'corepack'), [PNPM_SPEC, ...args], cwd);
const isText = (path) => TEXT_EXTENSIONS.has(extname(path).toLowerCase());
const inside = (root, path) => `${path}${sep}`.startsWith(`${root}${sep}`);

/** Every regular file below a directory; `dependencies` marks files inside an installed tree. */
async function* files(directory, dependencies = false) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const path = join(directory, entry.name);
    const installed = dependencies || entry.name === 'node_modules';
    if (entry.isDirectory()) yield* files(path, installed);
    else yield { path, dependencies: installed };
  }
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) !== 24) throw Error('Node 24 is required');
  const work = await mkdtemp(join(tmpdir(), 'keeco-appweave-stack-'));
  const source = join(work, 'upstream');
  try {
    await exec('git', ['clone', '--no-checkout', lock.repository, source], work);
    await exec('git', ['checkout', '--detach', lock.commit], source);
    for (const patch of lock.patches) await exec('git', ['apply', join(home, patch)], source);
    const domains = DOMAINS.map((domain) => ({
      directory: join(source, domain.directory),
      filter: domain.without ? ['--filter', `!${domain.without}`] : []
    }));
    // A flat dependency layout keeps the shipped tree shallow; links are replaced below. The
    // manager version check is bypassed exactly as the runtime source acquisition does.
    const flags = [
      '--frozen-lockfile',
      '--ignore-scripts',
      '--pm-on-fail=ignore',
      '--config.node-linker=hoisted'
    ];
    for (const domain of domains)
      await pnpm(['install', ...flags, ...domain.filter], domain.directory);
    await pnpm(
      ['--pm-on-fail=ignore', 'exec', 'tsc', '-p', 'tsconfig.json'],
      join(source, 'contracts')
    );
    // Building the contracts needed development packages. The shipped dependencies are installed
    // from scratch so that no development file survives the switch.
    await removeDependencyTrees(source);
    for (const domain of domains)
      await pnpm(['install', '--prod', ...flags, ...domain.filter], domain.directory);

    await rm(join(source, '.git'), { recursive: true, force: true });
    for (const path of PRUNE_ROOTS) await rm(join(source, path), { recursive: true, force: true });
    await prune(source);
    // Workspace packages reappear below node_modules when links are replaced; neutralizing the
    // sources first keeps every copy identical.
    const neutralized = await neutralize(source);
    await flatten(source, source);
    const leaks = await scan(source);
    if (leaks.length) {
      for (const { path, line } of leaks) console.error('leak:', relative(source, path), line);
      throw Error(`appweave_stack_leak_scan_failed: ${leaks.length} hit(s)`);
    }

    const upstreamSeal = await sealUpstream(source, lock.commit);
    await writeFile(join(source, 'keeco-installation.json'), JSON.stringify({ upstreamSeal }), {
      flag: 'wx',
      mode: 0o600
    });
    const entries = (await readdir(source)).sort();
    const archive = join(output, `upstream-${lock.commit}.tar.gz`);
    await createArchive(
      { cwd: source, file: archive, gzip: true, portable: true, noMtime: true },
      entries
    );
    await writeFile(
      join(output, 'LICENSE'),
      (await readFile(join(source, 'LICENSE'), 'utf8')).replaceAll('\r\n', '\n')
    );
    const bytes = await readFile(archive);
    const shipped = [];
    for await (const file of files(source)) shipped.push(relative(source, file.path));
    const binaries = shipped.filter((path) => SINGLE_PLATFORM_BINARY.test(path));
    if (binaries.length) {
      for (const path of binaries) console.error('single-platform binary package:', path);
      throw Error(`appweave_stack_single_platform_binary: ${binaries.length} file(s)`);
    }
    console.log(
      JSON.stringify(
        {
          commit: lock.commit,
          archive: relative(repository, archive),
          sha256: createHash('sha256').update(bytes).digest('hex'),
          megabytes: Math.round((bytes.length / 1024 / 1024) * 10) / 10,
          files: shipped.length,
          nativeBinaries: shipped.filter((path) => path.endsWith('.node')),
          neutralized
        },
        null,
        2
      )
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Remove every installed tree; one installed tree is never nested inside another. */
async function removeDependencyTrees(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.git') continue;
    const path = join(directory, entry.name);
    if (entry.name === 'node_modules') await rm(path, { recursive: true, force: true });
    else await removeDependencyTrees(path);
  }
}

/** Remove tests from the upstream sources; installed dependencies stay as published. */
async function prune(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = join(directory, entry.name);
    if (PRUNE_DIRECTORIES.has(entry.name)) await rm(path, { recursive: true, force: true });
    else if (entry.isDirectory()) await prune(path);
    else if (entry.isFile() && PRUNE_FILES.test(entry.name)) await rm(path, { force: true });
  }
}

/** Replace every link with a copy of its target, so the archive holds regular files only. A link
 *  to a build output this recipe does not produce carries nothing shippable and is dropped. */
async function flatten(source, directory, dependencies = false) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const [info, target] = await Promise.all([stat(path), realpath(path)]).catch(() => [
        null,
        null
      ]);
      await rm(path, { force: true });
      if (!info || !target) continue;
      if (!info.isDirectory()) await cp(target, path);
      // A workspace package keeps resolving its dependencies from the installed tree around the
      // link it was reached through; copying its own would nest one installation inside another.
      else if (inside(source, target) && !inside(join(source, 'node_modules'), target))
        await copySources(target, path);
      else await cp(target, path, { recursive: true, dereference: true });
    } else if (entry.isDirectory()) {
      const installed = dependencies || entry.name === 'node_modules';
      // Package binaries are link shims for development installs; the engine imports modules directly.
      if (entry.name === '.bin' && installed) await rm(path, { recursive: true, force: true });
      else await flatten(source, path, installed);
    }
  }
}

async function copySources(from, to) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) await copySources(source, target);
    else if (entry.isFile()) await cp(source, target);
  }
}

async function neutralize(source) {
  const changed = new Map();
  for await (const { path, dependencies } of files(source)) {
    if (dependencies || !isText(path) || (await lstat(path)).size > TEXT_FILE_MAX_BYTES) continue;
    const text = await readFile(path, 'utf8');
    let out = text;
    let count = 0;
    for (const [pattern, replacement] of NEUTRALIZE)
      out = out.replace(pattern, () => {
        count++;
        return replacement;
      });
    if (!count) continue;
    await writeFile(path, out);
    changed.set(relative(source, path), count);
  }
  return Object.fromEntries(changed);
}

async function scan(source) {
  const hits = [];
  for await (const { path } of files(source)) {
    if (!isText(path) || (await lstat(path)).size > TEXT_FILE_MAX_BYTES) continue;
    const lines = (await readFile(path, 'utf8')).split('\n');
    const index = lines.findIndex((line) => LEAK.test(line));
    if (index >= 0) hits.push({ path, line: index + 1 });
  }
  return hits;
}

await main();
