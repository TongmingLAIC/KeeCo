import {
  chmod,
  mkdir,
  readFile,
  readdir,
  lstat,
  writeFile,
  rm,
  mkdtemp,
  rename
} from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  parsePluginPackageMetadata,
  pluginPackagePathSchema,
  releasePluginDeclaration
} from '@keeco/contracts';
import { compileNativeProfile } from '@keeco/harness';
import { parseBundlePatch } from '@keeco/harness/bundle-patch';
import { importManifestPackage, parseAgentSkill } from '@keeco/imports';
import { parseManifest } from '@keeco/imports/manifest';
import { generatedManifestPatch } from '@keeco/imports/manifest-assembly';
import { build } from 'esbuild';
import { format, resolveConfig } from 'prettier';
import { HOSTS, hostRoster, readShippedPlugins } from './check-plugin-platforms.mjs';
import { writeSystemRegistry } from './system-plugin-registry.mjs';
import { reconcilePluginReleases } from './reconcile-plugin-releases.mjs';

async function publishBundleDirectory(staging, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(staging, target);
      return;
    } catch (error) {
      // A Windows file scanner can briefly hold a generated directory open.
      if (
        process.platform !== 'win32' ||
        attempt >= 6 ||
        !['EACCES', 'EBUSY', 'EPERM'].includes(error.code)
      )
        throw error;
      await wait(50 * (attempt + 1));
    }
  }
}

const root = fileURLToPath(new URL('../', import.meta.url));
const checkOnly = process.argv.includes('--check');
const modules = resolve(root, 'packages/plugins/src/modules');
const pluginPackage = JSON.parse(
  await readFile(resolve(root, 'packages/plugins/package.json'), 'utf8')
);
const shipped = await readShippedPlugins(root);
const records = {};
for (const { packageFile: path, sourcePrefix } of shipped) {
  const directory = dirname(resolve(root, path));
  const physicalPrefix = dirname(path) + '/';
  const sourceLabel = new RegExp('^// ' + RegExp.escape(physicalPrefix), 'gm');
  const sourceManifest = JSON.parse(await readFile(resolve(root, path), 'utf8'));
  const metadata = parsePluginPackageMetadata(sourceManifest);
  if (metadata.name !== '@keeco/plugins' || !metadata.runtime?.bundle?.entry)
    throw Error('Expected a plugin export: ' + path);
  const patchPaths = metadata.runtime.bundle.patch;
  if (patchPaths.length !== 1 || patchPaths[0] !== generatedManifestPatch)
    throw Error('Declare Cordis patches in keeco.yaml: ' + path);
  const name = metadata.runtime.bundle.entry.slice(2);
  const releaseRoot = './dist/releases/' + name + '/';
  for (const [key, entry] of Object.entries(sourceManifest.exports)) {
    const exported = pluginPackage.exports[key];
    if (
      !exported ||
      (entry === './package.json' && exported !== releaseRoot + 'package.json') ||
      (entry['keeco-source'] &&
        exported.import !== releaseRoot + pluginPackagePathSchema.parse(entry.import))
    )
      throw Error('Plugin release does not match its public package export: ' + key);
  }
  // Source-only resolution conditions are for the monorepo. Distribute runnable entries.
  const manifest = globalThis.structuredClone(sourceManifest);
  for (const entry of Object.values(manifest.exports))
    if (typeof entry === 'object') delete entry['keeco-source'];
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  if (Object.hasOwn(records, name)) throw Error('Duplicate builtin package: ' + name);
  const outputs = new Map();
  const entryPoints = Object.values(sourceManifest.exports)
    .filter((entry) => typeof entry === 'object' && 'keeco-source' in entry)
    .map((entry) => [entry['keeco-source'], entry.import]);
  for (const [source, target] of entryPoints) {
    const outputPath = pluginPackagePathSchema.parse(target);
    if (!outputPath.startsWith('dist/') || !manifest.files.includes(outputPath))
      throw Error('Expected a published dist entry: ' + target);
    const result = await build({
      absWorkingDir: root,
      entryPoints: [resolve(directory, pluginPackagePathSchema.parse(source))],
      outfile: resolve(directory, target),
      write: false,
      bundle: true,
      packages: 'external',
      format: 'esm',
      platform: 'node',
      target: 'es2023',
      legalComments: 'inline'
    });
    const [output] = result.outputFiles;
    // esbuild includes source labels in the bytes used for installation revision checks.
    outputs.set(
      outputPath,
      physicalPrefix === sourcePrefix
        ? output.contents
        : Buffer.from(output.text.replace(sourceLabel, `// ${sourcePrefix}`))
    );
  }
  const files = [{ path: 'package.json', content: manifestBytes }];
  // Only published assets enter the release. Source trees can also contain tests, clients and nested workspaces.
  async function addAsset(path) {
    if (pluginPackagePathSchema.parse(path) !== path)
      throw Error('Invalid published asset: ' + path);
    if (files.some((file) => file.path === path)) return;
    const generated = outputs.get(path);
    if (generated) {
      files.push({ path, content: generated });
      return;
    }
    const source = resolve(directory, path);
    const info = await lstat(source);
    if (info.isDirectory()) {
      for (const file of (await readdir(source, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name, 'en')
      )) {
        if (!(file.isDirectory() || file.isFile()))
          throw Error('Invalid release asset: ' + file.name);
        await addAsset(path + '/' + file.name);
      }
    } else if (info.isFile()) files.push({ path, content: await readFile(source) });
    else throw Error('Bundle assets must be regular files: ' + path);
  }
  for (const asset of manifest.files) {
    if (asset !== generatedManifestPatch) await addAsset(asset);
  }
  if (!manifest.files.includes('keeco.yaml'))
    throw Error('Builtin release must publish keeco.yaml: ' + name);
  const { supply } = importManifestPackage(files, [], { generateBundlePatch: true });
  const runtime = parsePluginPackageMetadata(supply.originalManifest).runtime;
  const sealed = new Map(supply.files.map((file) => [file.path, file.content]));
  const layers = runtime.bundle.patch.map((path) => {
    const content = sealed.get(path);
    if (!content) throw Error('Missing published Cordis patch: ' + path);
    return {
      origin: { kind: 'bundle', packageName: metadata.packageKey, patchPath: path },
      expressionsApproved: false,
      patches: parseBundlePatch(Buffer.from(content).toString('utf8'), path, false).patches
    };
  });
  const compiled = await compileNativeProfile(layers, {
    resolveModule: (entry) => entry.name === metadata.packageKey
  });
  if (
    compiled.diagnostics.length ||
    compiled.entries.some((entry) => entry.group || entry.disabled)
  )
    throw new Error(`Invalid host Bundle Profile: ${name}`);
  if (
    supply.components.find((part) => part.kind === 'bundle-host')?.descriptor.declaration
      ?.specVersion !== '1.1'
  )
    throw Error('Shipped Bundle requires a 1.1 declaration: ' + name);
  for (const releases of [
    resolve(root, 'packages/plugins/dist/releases'),
    resolve(root, 'dist/plugins')
  ]) {
    if (checkOnly) {
      // A clean checkout has no release directory. Verify the authored manifest and its projection.
      if (existsSync(releases)) {
        for (const path of ['keeco.yaml', 'package.json', generatedManifestPatch]) {
          const published = await readFile(resolve(releases, name, path)).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (!published?.equals(sealed.get(path)))
            throw Error(
              'Published Bundle file is missing or stale: ' + resolve(releases, name, path)
            );
        }
      }
      continue;
    }
    await mkdir(releases, { recursive: true });
    const staging = await mkdtemp(resolve(releases, '.' + name + '-'));
    try {
      for (const { path, content } of supply.files) {
        const target = resolve(staging, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      const target = resolve(releases, name);
      await chmod(staging, 0o755);
      await rm(target, { recursive: true, force: true });
      await publishBundleDirectory(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  records[name] = {
    supply: {
      ...supply,
      files: supply.files.map((file) => ({
        ...file,
        content:
          file.path === 'package.json'
            ? Array.from(file.content)
            : Buffer.from(file.content).toString('base64')
      }))
    },
    entries: compiled.entries,
    platforms: metadata.runtime.bundle.platforms ?? []
  };
}
await writeSystemRegistry(root, shipped, records, checkOnly);

// Give compiled modules a small ESM scope. Otherwise Node repeatedly decodes
// the entire public export map even when linking private relative imports.
if (!checkOnly)
  await writeFile(resolve(root, 'packages/plugins/dist/package.json'), '{"type":"module"}\n');

// Reconcile both generated outputs against the complete source roster. Hidden
// staging directories belong to potentially concurrent builds and are left alone.
for (const releases of ['packages/plugins/dist/releases', 'dist/plugins'])
  await reconcilePluginReleases(resolve(root, releases), Object.keys(records), checkOnly);
const target = resolve(root, 'packages/plugins/src/composition/host-bundles.generated.ts');
const output = await format(
  '// Generated from the builtin plugin packages by build-plugin-bundles.mjs.\n' +
    '// Exact immutable manifests and compiled patches shared by native and Node hosts.\n' +
    "import type { SerializedHostBundle } from './host-bundle.js';\n" +
    'export const hostBundles: Record<' +
    Object.keys(records)
      .map((key) => JSON.stringify(key))
      .join(' | ') +
    ', SerializedHostBundle> = ' +
    JSON.stringify(records) +
    ';\n',
  { ...(await resolveConfig(target)), parser: 'typescript' }
);
if (checkOnly) {
  if ((await readFile(target, 'utf8').catch(() => '')) !== output)
    throw new Error('Host Bundle assets are stale; run npm run bundles:build');
} else await writeFile(target, output);

const rosterTarget = resolve(root, 'packages/plugins/src/composition/host-rosters.generated.ts');
const rosterSource = await format(
  '// Generated by build-plugin-bundles.mjs: the shipped plugins whose keeco.yaml admits each host.\n' +
    'export const hostRosters = ' +
    JSON.stringify(Object.fromEntries(HOSTS.map((host) => [host.key, hostRoster(shipped, host)]))) +
    ' as const;\n',
  { ...(await resolveConfig(rosterTarget)), parser: 'typescript' }
);
if (checkOnly) {
  if ((await readFile(rosterTarget, 'utf8').catch(() => '')) !== rosterSource)
    throw new Error('Host plugin rosters are stale; run npm run bundles:build');
} else await writeFile(rosterTarget, rosterSource);

// This portable index is derived from the sealed bundles. Resource owners consume it
// without loading executable plugin code or embedding release archives in a client.
const permissionIds = {};
const sessionToolPermissions = new Map();
for (const [key, { supply }] of Object.entries(records)) {
  const declaration = releasePluginDeclaration(supply);
  if (declaration?.specVersion !== '1.1') continue;
  const ids = declaration.permissions?.length
    ? declaration.permissions.map((permission) => permission.id)
    : declaration.capabilities.flatMap((capability) =>
        (capability.permissions ?? []).map((permission) => permission.action)
      );
  if (ids.length) permissionIds[key] = [...new Set(ids)].sort();
  for (const capability of declaration.capabilities) {
    const permissions = capability.permissions ?? [];
    if (
      capability.kind !== 'session' ||
      permissions.length !== 1 ||
      permissions[0].action === capability.id
    )
      continue;
    const action = permissions[0].action;
    if (
      sessionToolPermissions.has(capability.id) &&
      sessionToolPermissions.get(capability.id) !== action
    )
      throw new Error(`Conflicting declared permissions for ${capability.id}`);
    sessionToolPermissions.set(capability.id, action);
  }
}
const permissionTarget = resolve(
  root,
  'packages/plugins/src/composition/resource-permissions.generated.ts'
);
const permissionsSource = await format(
  '// Generated by build-plugin-bundles.mjs from shipped plugin declarations.\n' +
    'export const shippedResourcePermissions = ' +
    JSON.stringify(permissionIds) +
    ' as const;\n' +
    'export const shippedSessionToolPermissions = ' +
    JSON.stringify(Object.fromEntries(sessionToolPermissions)) +
    ' as const;\n',
  { ...(await resolveConfig(permissionTarget)), parser: 'typescript' }
);
if (checkOnly) {
  if ((await readFile(permissionTarget, 'utf8').catch(() => '')) !== permissionsSource)
    throw new Error('Plugin permission declarations are stale; run npm run bundles:build');
} else await writeFile(permissionTarget, permissionsSource);

// Only first-party entries present in the distribution can link portable code.
// Uploaded skill metadata and installed packages cannot add modules to this list.
const contexts = [];
const sourceIds = new Set();
const entries = new Set();
for (const [name, path] of Object.entries(pluginPackage.exports)) {
  if (!name.startsWith('./skill-offers/')) continue;
  const key = name.slice('./skill-offers/'.length);
  if (!/^[a-z0-9-]+$/.test(key) || path !== './src/modules/' + key + '/keeco.yaml')
    throw Error('Invalid skill distribution entry: ' + name);
  const directory = resolve(modules, key);
  const manifest = resolve(directory, 'keeco.yaml');
  if (!existsSync(manifest)) continue;
  const { root: plugin, resources } = parseManifest(await readFile(manifest, 'utf8'));
  if (plugin !== 'Plugin/' + key) throw Error('Unexpected skill package: ' + plugin);
  for (const resource of resources.values()) {
    if (resource.kind !== 'Skill') continue;
    const slug = resource.metadata.name;
    const entry = resource.spec.path;
    if (entry !== 'skills/' + slug + '/SKILL.md') throw Error('Unexpected skill path: ' + entry);
    const skill = parseAgentSkill(await readFile(resolve(directory, entry)), slug);
    const id = skill.metadata.metadata?.['context-source'];
    if (!id) continue;
    const version = skill.metadata.metadata['context-version'];
    if (!version || sourceIds.has(id) || entries.has(skill.digest))
      throw Error('Invalid or ambiguous skill context: ' + id);
    sourceIds.add(id);
    entries.add(skill.digest);
    const implementation = 'skill-contexts/' + slug;
    if (!existsSync(resolve(directory, implementation + '.ts')))
      throw Error('Missing skill context: ' + id);
    contexts.push(
      '{id:' +
        JSON.stringify(id) +
        ',version:' +
        JSON.stringify(version) +
        ',digest:' +
        JSON.stringify(skill.digest) +
        ',load: async () => (await import(' +
        JSON.stringify('../modules/' + key + '/' + implementation + '.js') +
        ')).default}'
    );
  }
}
const contextTarget = resolve(root, 'packages/plugins/src/composition/skill-contexts.generated.ts');
const contextSource = await format(
  '// Generated by build-plugin-bundles.mjs from distributed skill entries.\n' +
    "import type { SkillContextRegistration } from './skill-context.js';\n" +
    'export const shippedSkillContexts: readonly SkillContextRegistration[] = [' +
    contexts.join(',') +
    '];\n',
  { ...(await resolveConfig(contextTarget)), parser: 'typescript' }
);
if (checkOnly) {
  if ((await readFile(contextTarget, 'utf8').catch(() => '')) !== contextSource)
    throw new Error('Skill context bindings are stale; run npm run bundles:build');
} else await writeFile(contextTarget, contextSource);
