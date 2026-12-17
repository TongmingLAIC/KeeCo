import { constants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkManifest } from '@keeco/imports/manifest';
export { checkManifest };

// The CLI reads a local, quiescent release directory. Package contents are never imported.
export async function readReleaseDirectory(root) {
  const directories = [];
  const files = [];
  const modes = new Map();
  let total = 0;
  async function walk(parent) {
    for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
      const path = parent ? parent + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git')
          throw Error('Expected a release directory without ' + path);
        if (directories.length >= 4096) throw Error('Package directory limit exceeded');
        directories.push(path);
        await walk(path);
      } else if (entry.isFile()) {
        if (files.length >= 4096) throw Error('Package file limit exceeded');
        const handle = await open(
          join(root, path),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
        try {
          const stat = await handle.stat();
          total += stat.size;
          if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || total > 64 * 1024 * 1024)
            throw Error('Invalid package file: ' + path);
          modes.set(path, stat.mode & 0o111 ? 0o755 : 0o644);
          files.push({ path, content: await handle.readFile() });
        } finally {
          await handle.close();
        }
      } else throw Error('Expected a regular package file: ' + path);
    }
  }
  await walk('');
  return { files, directories, modes };
}

async function assembleDirectory(root) {
  const { assembleManifestPackage } = await import('@keeco/imports/manifest-assembly');
  const { files, directories } = await readReleaseDirectory(root);
  const { root: key, parts, entries, resource } = assembleManifestPackage(files, { directories });
  let operations = 0;
  const modelRoutes = [];
  for (const [id, { resource, asset }] of parts) {
    if (asset.contract) operations += asset.contract.capabilities.length;
    if (asset.kind !== 'Model') continue;
    const { compileModelService, inlinePackageIcon } =
      await import('@keeco/model-adapters/model-services/compile');
    const declaration = inlinePackageIcon(
      {
        id,
        metadata: resource.metadata,
        spec: resource.spec,
        adapterModules: asset.adapterModules
      },
      files
    );
    for (const route of compileModelService(declaration, 'installed').routes) {
      operations += Object.keys(route.operations).length;
      modelRoutes.push({
        service: id,
        route: route.id,
        protocol: route.protocol,
        adapterProtocol: route.adapter?.protocol,
        operations: route.operations
      });
    }
  }
  console.log(
    JSON.stringify(
      {
        root: key,
        resources: [...parts.keys()],
        entries: entries.map((e) => e.id),
        operations,
        ...(modelRoutes.length && { modelRoutes }),
        dependencies: resource.spec.dependencies ?? {}
      },
      null,
      2
    )
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 2 && args[0] === '--assemble') await assembleDirectory(resolve(args[1]));
    else if (args.length === 1 && args[0] !== '--assemble') {
      const result = checkManifest(await readFile(args[0], 'utf8'));
      console.log(result.root + ' — ' + result.resources + ' resource(s), manifest checks passed');
    } else
      throw Error('Usage: check-keeco-manifest.mjs <keeco.yaml> | --assemble <package-directory>');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
