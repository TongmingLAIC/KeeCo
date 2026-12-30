import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bundleClosureSchema, parsePluginPackageMetadata } from '@keeco/contracts';
import { satisfies, valid } from 'semver';
import {
  digestTree,
  type InstalledContent,
  type PackageApproval,
  type PackageStore
} from './packages.js';
import type { AcquiredPluginPackage } from './package-fetch.js';

/** Copy verified package content; PackageStore's private descriptor is never an executable asset. */
export async function readInstalledPackage(pkg: InstalledContent) {
  if ((await digestTree(pkg.directory)) !== pkg.descriptor.contentDigest)
    throw new Error('插件包内容已变化。');
  const files: { path: string; content: Uint8Array }[] = [];
  const walk = async (relative: string) => {
    for (const entry of await readdir(join(pkg.directory, relative), { withFileTypes: true })) {
      if (!relative && entry.name === 'keeco-package.json') continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile())
        files.push({ path, content: await readFile(join(pkg.directory, path)) });
      else throw new Error('插件包内容包含链接或特殊文件。');
    }
  };
  await walk('');
  if ((await digestTree(pkg.directory)) !== pkg.descriptor.contentDigest)
    throw new Error('插件包内容在复制过程中发生变化。');
  return files;
}

/** Retain the complete dependency graph as artifacts so activation/restart never needs the registry. */
export async function portablePackageFiles(acquired: AcquiredPluginPackage) {
  const files = await readInstalledPackage(acquired.root);
  if (
    files.some(
      (file) => file.path === 'keeco.lock.json' || file.path.startsWith('.keeco-packages/')
    )
  )
    throw new Error('源插件包使用了保留的闭包路径。');
  const pick = (pkg: InstalledContent) => ({
    name: pkg.descriptor.name,
    version: pkg.descriptor.version,
    contentDigest: pkg.descriptor.contentDigest,
    dependencies: pkg.descriptor.dependencies
  });
  const dependencies = acquired.packages.filter(
    (pkg) => pkg.descriptor.name !== acquired.root.descriptor.name
  );
  const lock = bundleClosureSchema.parse({
    version: 1,
    root: pick(acquired.root),
    packages: dependencies.map((pkg, index) => ({
      ...pick(pkg),
      prefix: `.keeco-packages/p${index}/`
    }))
  });
  for (let index = 0; index < dependencies.length; index++) {
    for (const file of await readInstalledPackage(dependencies[index]!))
      files.push({ ...file, path: lock.packages[index]!.prefix + file.path });
  }
  files.push({ path: 'keeco.lock.json', content: Buffer.from(JSON.stringify(lock)) });
  return files;
}

export async function sealPortablePackage(input: {
  store: PackageStore;
  files: readonly { path: string; content: Uint8Array }[];
  approval: PackageApproval;
  hostPeers: readonly { name: string; version: string }[];
}) {
  const lockBytes = input.files.find((file) => file.path === 'keeco.lock.json')?.content;
  const lock = lockBytes
    ? bundleClosureSchema.parse(JSON.parse(new TextDecoder().decode(lockBytes)))
    : null;
  if (
    lock &&
    (new Set(lock.packages.map((pkg) => pkg.name)).size !== lock.packages.length ||
      new Set(lock.packages.map((pkg) => pkg.prefix)).size !== lock.packages.length ||
      lock.packages.some((pkg) => pkg.name === lock.root.name))
  )
    throw new Error('插件包闭包身份重复。');
  const hostPeers = new Map(input.hostPeers.map((peer) => [peer.name, peer.version]));
  const versions = new Map(lock?.packages.map((pkg) => [pkg.name, pkg.version]) ?? []);
  const seal = async (files: typeof input.files, pin?: NonNullable<typeof lock>['root']) => {
    const bytes = files.find((file) => file.path === 'package.json')?.content;
    if (!bytes) throw new Error('闭包中缺少插件包清单。');
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      typeof manifest.name !== 'string' ||
      !valid(manifest.version) ||
      manifest.name.startsWith('@deepseek-ai/')
    )
      throw new Error('闭包中的插件包身份不受支持。');
    if (pin && (pin.name !== manifest.name || pin.version !== manifest.version))
      throw new Error('闭包身份不一致。');
    const dependencies = pin?.dependencies ?? {};
    const declared = { ...manifest.dependencies, ...manifest.optionalDependencies } as Record<
      string,
      string
    >;
    for (const [name, range] of Object.entries(declared)) {
      const version = hostPeers.get(name) ?? dependencies[name];
      if (!version && Object.hasOwn(manifest.optionalDependencies ?? {}, name)) continue;
      if (!version || !satisfies(version, range, { includePrerelease: true }))
        throw new Error(`依赖 ${name} 未锁定且未由宿主提供。`);
    }
    for (const [name, version] of Object.entries(dependencies))
      if (!Object.hasOwn(declared, name) || versions.get(name) !== version || hostPeers.has(name))
        throw new Error('闭包依赖不一致。');
    const installed = await input.store.install(
      {
        name: manifest.name,
        version: manifest.version,
        source: 'approved-archive',
        approval: input.approval,
        dependencies,
        manifest,
        ...(manifest.peerDependencies ? { peerDependencies: manifest.peerDependencies } : {})
      },
      {
        entries: (async function* () {
          for (const file of files)
            yield {
              path: file.path,
              bytes: file.content,
              size: file.content.byteLength,
              kind: 'file' as const
            };
        })()
      }
    );
    if (pin && installed.descriptor.contentDigest !== pin.contentDigest)
      throw new Error('闭包内容摘要不一致。');
    return installed;
  };
  for (const pkg of lock?.packages ?? []) {
    if (hostPeers.has(pkg.name)) throw new Error('闭包不能内嵌宿主对等依赖。');
    await seal(
      input.files
        .filter((file) => file.path.startsWith(pkg.prefix))
        .map((file) => ({ ...file, path: file.path.slice(pkg.prefix.length) })),
      pkg
    );
  }
  const reserved = input.files.filter((file) => file.path.startsWith('.keeco-packages/'));
  if (reserved.some((file) => !lock?.packages.some((pkg) => file.path.startsWith(pkg.prefix))))
    throw new Error('闭包中存在未列出的插件包。');
  const rootFiles = input.files.filter(
    (file) => file.path !== 'keeco.lock.json' && !file.path.startsWith('.keeco-packages/')
  );
  const installed = await seal(rootFiles, lock?.root);
  if (parsePluginPackageMetadata(installed.descriptor.manifest).format !== 'keeco')
    throw new Error('需要适配后的 KeeCo 根插件包。');
  return installed;
}
