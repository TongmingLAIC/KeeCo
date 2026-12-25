import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { bundleClosureSchema, pluginPackageNameSchema } from '@keeco/contracts';
import { readFolder, readPlainFile, type readBudget } from './folder.js';
import { textOf, type ProjectFile } from './problems.js';

export interface DependencyPackage {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  files: ProjectFile[];
}
const lockPath = 'keeco.lock.json';

export function suppliedPackages(files: readonly ProjectFile[]) {
  const lock = files.find((file) => file.path === lockPath);
  return lock ? bundleClosureSchema.parse(JSON.parse(textOf(lock))).packages : [];
}

/** The digest the package store computes over the same files on disk. */
function digestOf(files: readonly ProjectFile[]) {
  const hash = createHash('sha256');
  for (const { path, content } of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const name = Buffer.from(path);
    const frame = Buffer.alloc(16);
    frame.writeBigUInt64BE(BigInt(name.byteLength), 0);
    frame.writeBigUInt64BE(BigInt(content.byteLength), 8);
    hash.update(frame).update(name).update(content);
  }
  return hash.digest('hex');
}

/** Adds the npm packages of a project to its package, so that installing never needs a registry. */
export function packDependencies(
  root: { name: string; version: string; files: readonly ProjectFile[] },
  dependencies: readonly DependencyPackage[]
): ProjectFile[] {
  if (!dependencies.length) return [...root.files];
  const versions = new Map(dependencies.map(({ name, version }) => [name, version]));
  const pinned = (declared: Record<string, string>) =>
    Object.fromEntries(
      Object.keys(declared).flatMap((name) => {
        const version = versions.get(name);
        return version ? [[name, version]] : [];
      })
    );
  const manifest = JSON.parse(textOf(root.files.find((file) => file.path === 'package.json')!)) as {
    dependencies?: Record<string, string>;
  };
  const packages = dependencies.map((entry, index) => ({
    name: entry.name,
    version: entry.version,
    contentDigest: digestOf(entry.files),
    dependencies: pinned(entry.dependencies),
    prefix: `.keeco-packages/p${index}/`
  }));
  const lock = bundleClosureSchema.parse({
    version: 1,
    root: {
      name: root.name,
      version: root.version,
      contentDigest: digestOf(root.files),
      dependencies: pinned(manifest.dependencies ?? {})
    },
    packages
  });
  return [
    ...root.files,
    ...dependencies.flatMap((entry, index) =>
      entry.files.map((file) => ({ ...file, path: packages[index]!.prefix + file.path }))
    ),
    { path: lockPath, content: new TextEncoder().encode(JSON.stringify(lock)) }
  ];
}

/** What `npm install` placed in the project, starting from the dependencies it declares. */
export async function readDependencies(
  directory: string,
  files: readonly ProjectFile[],
  budget: ReturnType<typeof readBudget>
): Promise<DependencyPackage[]> {
  const modules = join(directory, 'node_modules');
  const manifestOf = (text: string) =>
    JSON.parse(text) as {
      version: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
  const readManifest = async (path: string) => {
    try {
      return manifestOf((await readPlainFile(path, 1024 * 1024)).toString('utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  };
  const root = files.find((entry) => entry.path === 'package.json');
  if (!root) return [];
  const packages = new Map<string, DependencyPackage>();
  const queue: { name: string; from?: string }[] = Object.keys(
    manifestOf(textOf(root)).dependencies ?? {}
  ).map((name) => ({ name }));
  for (const { name, from } of queue) {
    pluginPackageNameSchema.parse(name);
    if (from && (await readManifest(join(modules, from, 'node_modules', name, 'package.json'))))
      throw new Error(`${from} 需要另一个版本的 ${name}，插件里每个依赖只能有一个版本。`);
    if (packages.has(name)) continue;
    const manifest = await readManifest(join(modules, name, 'package.json'));
    if (!manifest) continue;
    if (packages.size >= 128) throw new Error('项目依赖超过 128 个。');
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies };
    packages.set(name, {
      name,
      version: manifest.version,
      dependencies,
      files: await readFolder(join(modules, name), budget)
    });
    queue.push(...Object.keys(dependencies).map((next) => ({ name: next, from: name })));
  }
  return [...packages.values()];
}
