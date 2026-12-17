/**
 * Deterministic first-party code archives shared by the API stager and the
 * CLI Worker: both roles must derive the SAME digest for
 * the same package bytes, so the archive format lives in this package — one
 * implementation, two callers — instead of drifting copies in each app.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const ARCHIVE_HEADER = 'keeco-trusted-code/v1\0';
// Incremental builds can leave old console code in dist after independent publication.
const consoleDirectories = new Set(
  ['platform-console', 'tenant-console', 'console-ui'].flatMap((key) =>
    ['modules', 'releases'].map((tree) => join('packages', 'plugins', 'dist', tree, key))
  )
);

/** Package groups contain workspaces, but are not themselves loadable packages. */
async function packagePaths(root: string, directory = 'packages'): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    if (!entry.isDirectory() || ['node_modules', 'dist', 'src'].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (existsSync(join(root, path, 'package.json'))) {
      result.push(path);
      // Builtin implementation units retain independent dependency graphs,
      // but their source and archives belong to the plugins tree.
      if (path === join('packages', 'plugins') && existsSync(join(root, path, 'src/modules')))
        result.push(...(await packagePaths(root, join(path, 'src/modules'))));
    } else result.push(...(await packagePaths(root, path)));
  }
  return result;
}

async function filesUnder(root: string, directory: string): Promise<string[]> {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && consoleDirectories.has(path)) continue;
    if (entry.isDirectory()) files.push(...(await filesUnder(root, path)));
    else if (entry.isFile() && !/\.(?:d\.ts|map|tsbuildinfo)$/.test(entry.name)) files.push(path);
    else if (entry.isSymbolicLink()) throw new Error('Trusted deployment contains a symlink');
  }
  return files;
}

// LinkeeMem ships its runtime as root-level JavaScript and has no build step.
async function packageRuntimeFiles(root: string, packagePath: string, requireBuild: boolean) {
  if (packagePath === join('packages', 'linkeemem')) {
    const paths = ['index.js', 'LICENSE', 'PScript-LICENSE', 'NOTICE'].map((file) =>
      join(packagePath, file)
    );
    for (const path of paths)
      if (!(await lstat(join(root, path))).isFile())
        throw new Error('Expected a regular package file: ' + path);
    return paths;
  }
  const dist = join(packagePath, 'dist');
  return requireBuild || existsSync(join(root, dist)) ? filesUnder(root, dist) : [];
}

/** Assets consumed by first-party packages must be pinned with their code. */
async function packageAssets(root: string, packagePath: string): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(root, packagePath, 'package.json'), 'utf8')) as {
    files?: unknown;
  };
  const declared = Array.isArray(manifest.files) ? manifest.files : [];
  const assets = [];
  for (const file of ['keeco.yaml', 'plugin.json', 'README.md', 'icon.svg']) {
    if (declared.includes(file) && existsSync(join(root, packagePath, file)))
      assets.push(`${packagePath}/${file}`);
  }
  for (const directory of declared) {
    if (
      typeof directory === 'string' &&
      /^src\/modules\/command-[a-z]+\/icon\.svg$/.test(directory)
    )
      assets.push(join(packagePath, directory));
    if (
      typeof directory === 'string' &&
      /^(?:manifest|skills|themes|src\/modules\/[a-z0-9-]+\/(?:skills|agent-plugin))$/.test(
        directory
      )
    )
      assets.push(...(await filesUnder(root, join(packagePath, directory))));
  }
  return assets;
}

/**
 * The deterministic byte stream for one compiled first-party package or the
 * whole deployment: header, then sorted `path\0length\0bytes` records with
 * forward-slash-normalized paths relative to the repo root.
 */
export async function buildCodeArchive(root: string, paths: readonly string[]): Promise<Buffer> {
  // Normalize BEFORE sorting: inputs collected on Windows carry OS separators,
  // whose code units order differently from the archive's forward-slash form,
  // so the decoder's strict record order would reject the stream. Normalizing
  // first keeps one byte-identical archive across platforms (the stager and a
  // recovery Worker must derive the same digest). Equal inputs collapse — two
  // identical records could never decode.
  const records = [
    ...new Set(paths.map((path) => relative(root, join(root, path)).split(sep).join('/')))
  ].sort();
  const chunks: Buffer[] = [Buffer.from(ARCHIVE_HEADER)];
  for (const path of records) {
    const bytes = await readFile(join(root, path));
    chunks.push(Buffer.from(`${path}\0${bytes.byteLength}\0`), bytes);
  }
  return Buffer.concat(chunks);
}

/** One decoded file of a first-party code archive, at its repo-relative path. */
export interface DecodedCodeFile {
  readonly path: string;
  readonly bytes: Buffer;
}

/**
 * R07.4: decode the deterministic first-party archive format back into files.
 * This is the recovery-side twin of {@link buildCodeArchive} — one format, one
 * implementation, so a Worker restoring an old publication parses exactly the
 * bytes the API stager sealed. Malformed, truncated, reordered, or
 * path-escaping records refuse; recovery never guesses at corrupt bytes.
 */
export function decodeCodeArchive(bytes: Uint8Array): readonly DecodedCodeFile[] {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = Buffer.from(ARCHIVE_HEADER);
  if (view.length < header.length || !view.subarray(0, header.length).equals(header))
    throw new Error('Trusted code archive header is missing');
  const files: DecodedCodeFile[] = [];
  let offset = header.length;
  while (offset < view.length) {
    const pathEnd = view.indexOf(0, offset);
    if (pathEnd === -1) throw new Error('Trusted code archive record is truncated');
    const path = view.toString('utf8', offset, pathEnd);
    const lengthEnd = view.indexOf(0, pathEnd + 1);
    if (lengthEnd === -1) throw new Error('Trusted code archive record is truncated');
    const lengthText = view.toString('utf8', pathEnd + 1, lengthEnd);
    if (!/^\d+$/.test(lengthText) || (lengthText.startsWith('0') && lengthText !== '0'))
      throw new Error(`Trusted code archive record for ${path || '(empty)'} has an invalid length`);
    const length = Number(lengthText);
    const start = lengthEnd + 1;
    if (!Number.isSafeInteger(length) || start + length > view.length)
      throw new Error(`Trusted code archive record for ${path || '(empty)'} exceeds its bytes`);
    if (
      path === '' ||
      path.startsWith('/') ||
      path.includes('\\') ||
      path.split('/').includes('..')
    )
      throw new Error(`Trusted code archive record path escapes its root: ${path}`);
    if (files.length > 0 && !(files[files.length - 1]!.path < path))
      throw new Error('Trusted code archive records are out of order');
    files.push({ path, bytes: view.subarray(start, start + length) });
    offset = start + length;
  }
  if (files.length === 0) throw new Error('Trusted code archive is empty');
  return files;
}

/** Whether a byte stream carries the archive header (vs. a legacy raw-file pin). */
export function isCodeArchive(bytes: Uint8Array): boolean {
  const header = Buffer.from(ARCHIVE_HEADER);
  if (bytes.byteLength < header.length) return false;
  return Buffer.from(bytes.buffer, bytes.byteOffset, header.length).equals(header);
}

/** A package archive's files re-rooted at the package directory + its manifest. */
export interface StrippedCodePackage {
  readonly prefix: string;
  readonly files: readonly { readonly path: string; readonly bytes: Buffer }[];
  readonly manifest: {
    readonly name?: unknown;
    readonly version?: unknown;
    readonly dependencies?: unknown;
  };
}

/**
 * Re-root a decoded package archive at its `packages/<dir>/` prefix and read
 * the embedded package.json. Every record must live under ONE package prefix
 * whose root holds a package.json — a deployment bundle or a mixed tree is
 * not a loadable package and refuses.
 */
export function stripCodeArchivePackage(files: readonly DecodedCodeFile[]): StrippedCodePackage {
  if (!files.length || files.some((file) => !file.path.startsWith('packages/')))
    throw new Error('Code archive paths are not package-rooted');
  const manifests = files
    .filter((file) => /^packages\/(?:[a-z0-9-]+\/)+package\.json$/.test(file.path))
    .sort((a, b) => a.path.length - b.path.length);
  const prefix = manifests[0]?.path.slice(0, -'/package.json'.length);
  if (!prefix) throw new Error('Code archive package has no package.json');
  if (files.some((file) => !file.path.startsWith(prefix + '/')))
    throw new Error('Code archive does not hold exactly one package');
  const stripped = files.map((file) => ({
    path: file.path.slice(prefix.length + 1),
    bytes: file.bytes
  }));
  if (stripped.some((file) => file.path === '' || file.path.startsWith('/')))
    throw new Error('Code archive record escaped its package prefix');
  const manifestFile = stripped.find((file) => file.path === 'package.json');
  if (!manifestFile) throw new Error('Code archive package has no package.json');
  let manifest: StrippedCodePackage['manifest'];
  try {
    manifest = JSON.parse(manifestFile.bytes.toString('utf8')) as StrippedCodePackage['manifest'];
  } catch (cause) {
    throw new Error(`Code archive package.json is not valid JSON: ${String(cause)}`, { cause });
  }
  return { prefix, files: stripped, manifest };
}

/** sha256 digest in the publication pin format. */
export function digestCodeBytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export interface FirstPartyCode {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly bytes: Buffer;
}

interface PackageManifest {
  name: string;
  version: string;
}

/**
 * Resolve one `@keeco/*` package name to its compiled archive: the deployment
 * archive for entries assembled inside an app (`@keeco/foundation`,
 * `@keeco/execution-binding`), or a package archive (`package.json` +
 * `dist/**`) for everything else. Any other name fails: trusted code never
 * guesses a source.
 */
export async function firstPartyCodeFor(
  root: string,
  name: string
): Promise<Omit<FirstPartyCode, 'name'>> {
  if (name === '@keeco/foundation' || name === '@keeco/execution-binding') {
    const paths = ['package-lock.json', 'apps/api/package.json'];
    paths.push(...(await filesUnder(root, 'apps/api/dist')));
    for (const packagePath of await packagePaths(root)) {
      paths.push(`${packagePath}/package.json`, ...(await packageAssets(root, packagePath)));
      paths.push(...(await packageRuntimeFiles(root, packagePath, false)));
    }
    const manifest = JSON.parse(
      await readFile(join(root, 'apps/api/package.json'), 'utf8')
    ) as PackageManifest;
    const bytes = await buildCodeArchive(root, paths);
    return { version: manifest.version, digest: digestCodeBytes(bytes), bytes };
  }
  const match = /^@keeco\/([a-z0-9-]+)(?:\/[a-z0-9-]+)*$/.exec(name);
  if (!match) throw new Error(`No trusted first-party code source for ${name}`);
  const candidates: string[] = [];
  for (const path of await packagePaths(root)) {
    const manifest = JSON.parse(
      await readFile(join(root, path, 'package.json'), 'utf8')
    ) as PackageManifest;
    if (manifest.name === `@keeco/${match[1]}`) candidates.push(path);
  }
  if (candidates.length !== 1)
    throw new Error(`Trusted package identity is missing or ambiguous for ${name}`);
  const packagePath = candidates[0]!;
  const manifest = JSON.parse(
    await readFile(join(root, packagePath, 'package.json'), 'utf8')
  ) as PackageManifest;
  if (manifest.name !== `@keeco/${match[1]}`)
    throw new Error(`Trusted package identity changed for ${name}`);
  // R07.4: every package — Monitor included — pins the standard archive form
  // (package.json + dist/**). The legacy single-file Monitor pin carried no
  // manifest, so its dependency edges were invisible to closure pinning and
  // archive recovery could not prove the pinned tree was self-contained.
  const assets = await packageAssets(root, packagePath);
  const bytes = await buildCodeArchive(root, [
    `${packagePath}/package.json`,
    ...(await packageRuntimeFiles(root, packagePath, true)),
    ...assets
  ]);
  return { version: manifest.version, digest: digestCodeBytes(bytes), bytes };
}

/** Digest-aware wrapper over {@link firstPartyCodeFor}. */
export async function firstPartyCode(root: string, name: string): Promise<FirstPartyCode> {
  const code = await firstPartyCodeFor(root, name);
  return {
    name,
    version: code.version,
    digest: code.digest || digestCodeBytes(code.bytes),
    bytes: code.bytes
  };
}

/** The workspace package name behind a pin or entry name (subpaths collapse). */
export function packageNameOf(name: string): string {
  const match = /^@keeco\/([a-z0-9-]+)(?:\/[a-z0-9-]+)*$/.exec(name);
  return match ? `@keeco/${match[1]}` : name;
}

/**
 * Pins whose bytes are the whole deployment rather than one loadable package.
 * They stay in the artifact list for byte verification, but recovery never
 * stages or imports them — a deployment bundle is not a package.
 */
export const deploymentPinPackages: ReadonlySet<string> = new Set([
  '@keeco/foundation',
  '@keeco/execution-binding'
]);

/**
 * R07.4: the FULL first-party closure behind a set of entry names — each
 * entry's package plus every transitive `@keeco/*` dependency of every pinned
 * package, read from the byte archives themselves (the same bytes recovery
 * will decode), never from the running process's module registry. The stager
 * pins this whole set, so a Worker restoring the publication later can stage
 * every `@keeco/*` edge from retained bytes instead of silently resolving
 * dependencies against whatever the current deployment happens to have.
 */
export async function firstPartyClosure(
  root: string,
  names: readonly string[]
): Promise<readonly FirstPartyCode[]> {
  const out = new Map<string, FirstPartyCode>();
  const coveredPackages = new Set<string>();
  const queue = [...names];
  const enqueued = new Set(names);
  while (queue.length > 0) {
    const name = queue.shift()!;
    const code = await firstPartyCode(root, name);
    out.set(name, code);
    const packageName = packageNameOf(name);
    coveredPackages.add(packageName);
    if (deploymentPinPackages.has(packageName)) continue;
    const stripped = stripCodeArchivePackage(decodeCodeArchive(code.bytes));
    const dependencies = stripped.manifest.dependencies;
    if (dependencies === undefined || dependencies === null) continue;
    if (typeof dependencies !== 'object' || Array.isArray(dependencies))
      throw new Error(`Trusted package ${packageName} has an invalid dependency map`);
    for (const dependency of Object.keys(dependencies as Record<string, unknown>)) {
      if (!dependency.startsWith('@keeco/')) continue;
      if (enqueued.has(dependency)) continue;
      if (coveredPackages.has(packageNameOf(dependency))) continue;
      queue.push(dependency);
      enqueued.add(dependency);
    }
  }
  return [...out.values()];
}
