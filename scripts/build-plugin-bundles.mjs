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
import { prepareCapabilities } from './plugin-capabilities.mjs';
import { Buffer } from 'node:buffer';
import { existsSync, globSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  parsePluginPackageMetadata,
  pluginPackagePathSchema,
  releasePluginDeclaration
} from '@keeco/contracts';
import { compileNativeProfile } from '@keeco/harness';
import { parseBundlePatch } from '@keeco/harness/bundle-patch';
import { importManifestPackage } from '@keeco/imports';
import { parseManifest } from '@keeco/imports/manifest';
import { generatedManifestPatch } from '@keeco/imports/manifest-assembly';
import { build } from 'esbuild';
import { format, resolveConfig } from 'prettier';
import ts from 'typescript';
import { z } from 'zod';
import { pluginBuildIndex, checkPluginBuild } from './plugin-build.mjs';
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
const shipped = await readShippedPlugins(root);
const buildIndex = pluginBuildIndex(root, shipped);
checkPluginBuild(buildIndex);
const pluginPackage = buildIndex.manifest;
const providers = prepareCapabilities(root, { check: checkOnly });
const records = {};
const hostServices = new Map();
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
  const parsed = parseManifest(Buffer.from(sealed.get('keeco.yaml')).toString('utf8'));
  const { annotations } = parsed.resources.get(parsed.root).metadata;
  const hostService = annotations?.['keeco.dev/host-service'];
  if (hostService !== undefined) {
    if (
      !['mobile', 'desktop'].includes(hostService) ||
      !metadata.runtime.bundle.platforms.includes(hostService)
    )
      throw new Error('Invalid host service platform: ' + name);
    hostServices.set(name, hostService);
  }
  const webInstallation = annotations?.['keeco.dev/web-installation'];
  const desktopMobileCatalog = annotations?.['keeco.dev/desktop-mobile-catalog'];
  if (
    desktopMobileCatalog !== undefined &&
    (!['visible', 'hidden'].includes(desktopMobileCatalog) ||
      !metadata.runtime.bundle.platforms.includes('desktop'))
  )
    throw new Error('Invalid desktop mobile catalog policy: ' + name);
  if (
    webInstallation !== undefined &&
    (!['personal', 'shared', 'account'].includes(webInstallation) ||
      !metadata.runtime.bundle.platforms.includes('web'))
  )
    throw new Error('Invalid Web installation policy: ' + name);
  records[name] = {
    ...(webInstallation && { webInstallation }),
    ...(desktopMobileCatalog && { desktopMobileCatalog }),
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
await writeSystemRegistry(root, shipped, records, checkOnly, hostServices);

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

const webBundles = new Set(hostRoster(shipped, { systems: ['web'] }));
const webUI = [];
for (const { name, packageFile } of shipped) {
  const directory = dirname(resolve(root, packageFile));
  if (!existsSync(resolve(directory, 'web-ui.ts'))) continue;
  if (!webBundles.has(name) || !existsSync(resolve(directory, 'client/contributions/runtime.ts')))
    throw new Error('Shared Web UI requires a shipped Web plugin and runtime: ' + name);
  webUI.push({
    path: '../modules/' + relative(modules, directory).replaceAll('\\', '/') + '/web-ui.js',
    packageKey: records[name].supply.packageKey
  });
}
const webUITarget = resolve(root, 'packages/plugins/src/composition/web-ui.generated.ts');
const webUISource = await format(
  '// Generated by build-plugin-bundles.mjs from shipped Web plugins.\n' +
    "import type { RuntimePluginProjection } from '@keeco/plugin-platform/composition/portable';\n" +
    webUI.map(({ path }, i) => `import projection${i} from ${JSON.stringify(path)};\n`).join('') +
    'export const sharedWebUI: readonly { packageKey: string; projection: RuntimePluginProjection }[] = [' +
    webUI
      .map(
        ({ packageKey }, i) =>
          `{ packageKey: ${JSON.stringify(packageKey)}, projection: projection${i} }`
      )
      .join(',') +
    '];\n',
  { ...(await resolveConfig(webUITarget)), parser: 'typescript' }
);
if (checkOnly) {
  if ((await readFile(webUITarget, 'utf8').catch(() => '')) !== webUISource)
    throw new Error('Web UI declarations are stale; run npm run bundles:build');
} else await writeFile(webUITarget, webUISource);

// This portable index is derived from the sealed bundles. Resource owners consume it
// without loading executable plugin code or embedding release archives in a client.
const permissionIds = {};
const sessionToolPermissions = new Map();
const declarations = new Map();
for (const [key, { supply }] of Object.entries(records)) {
  const declaration = releasePluginDeclaration(supply);
  if (declaration?.specVersion !== '1.1') continue;
  declarations.set(key, declaration);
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
      permissions[0].connection ||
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

// Only native tools selected by a shipped resource owner may use its application policy.
const toolId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/);
const selection = z.strictObject({
  applicationDomain: z.literal(true),
  linkedActions: z.array(toolId).default([]),
  operations: z.array(toolId).default([]),
  goalOperations: z.array(toolId).default([]),
  aliases: z.record(toolId, z.array(toolId).min(1)).default({})
});
const permissionFiles = new Set(
  globSync('**/tool-permissions.json', {
    cwd: modules,
    exclude: ['**/node_modules/**', '**/dist/**']
  }).map((file) => resolve(modules, file))
);
const applicationDomains = new Map();
const actionOwners = new Map();
const applicationToolPermissions = new Map();
const goalOperations = new Map();
for (const { name, packageFile } of shipped) {
  const path = resolve(root, dirname(packageFile), 'tool-permissions.json');
  if (!permissionFiles.delete(path)) continue;
  const selected = selection.parse(JSON.parse(await readFile(path, 'utf8')));
  const declaration = declarations.get(name);
  if (!declaration || !permissionIds[name]?.length)
    throw new Error('Missing application permission owner: ' + name);
  // A resource owner may accept actions supplied only by a separate shipped integration.
  const linked = selected.linkedActions.filter((action) =>
    [...declarations.values()].some(
      (provider) =>
        provider !== declaration &&
        provider.capabilities.some(
          (capability) =>
            capability.kind === 'application' &&
            capability.availability === 'host' &&
            capability.permissions?.length === 1 &&
            capability.permissions[0].resourceType === name &&
            capability.permissions[0].action === action &&
            !capability.permissions[0].connection &&
            !capability.permissions[0].target
        )
    )
  );
  for (const action of [...permissionIds[name], ...linked]) {
    if (actionOwners.has(action)) throw new Error('Duplicate application permission: ' + action);
    actionOwners.set(action, name);
  }
  const fromOwner = 'shippedResourcePermissions[' + JSON.stringify(name) + ']';
  applicationDomains.set(
    name,
    linked.length
      ? '[...' + fromOwner + ',' + linked.map((id) => JSON.stringify(id)).join(',') + ']'
      : fromOwner
  );
  const staticOperation = (id) => {
    const capability = declaration.capabilities.find((entry) => entry.id === id);
    if (
      capability &&
      (capability.permissions?.length !== 1 ||
        capability.permissions[0].connection ||
        capability.permissions[0].target)
    )
      throw new Error(`Invalid native tool permission for ${name}: ${id}`);
    return capability;
  };
  const bind = (id, alias) => {
    const capability = staticOperation(id);
    const required = capability?.permissions[0];
    const permission = declaration.permissions?.find(
      (entry) => entry.id === (alias ?? required?.action)
    );
    if (
      !permission ||
      (!alias && capability?.kind !== 'application') ||
      (required && required.resourceType !== permission.resourceType) ||
      (alias && capability && (capability.kind !== 'session' || required.action !== id))
    )
      throw new Error(`Invalid native tool permission for ${name}: ${id}`);
    if (
      applicationToolPermissions.has(id) ||
      [...declarations].some(
        ([key, other]) =>
          other.permissions?.some((entry) => entry.id === id) ||
          (key !== name && other.capabilities.some((entry) => entry.id === id))
      )
    )
      throw new Error(`Conflicting native tool permission for ${name}: ${id}`);
    applicationToolPermissions.set(id, permission.id);
  };
  for (const id of selected.operations) bind(id);
  for (const [permission, ids] of Object.entries(selected.aliases))
    for (const id of ids) bind(id, permission);
  for (const id of selected.goalOperations) {
    const capability = staticOperation(id);
    const required = capability?.permissions[0];
    if (
      capability?.kind !== 'application' ||
      capability.availability !== 'host' ||
      required.resourceType !== name ||
      !permissionIds[name]?.includes(required.action) ||
      goalOperations.has(required.action)
    )
      throw new Error(`Invalid goal operation for ${name}: ${id}`);
    goalOperations.set(required.action, capability.version);
  }
}
if (permissionFiles.size)
  throw Error('No shipped permission owner for: ' + [...permissionFiles].join(', '));
const permissionTarget = resolve(
  root,
  'packages/plugins/src/composition/resource-permissions.generated.ts'
);
const permissionsSource = await format(
  '// Generated by build-plugin-bundles.mjs from shipped plugin declarations.\n' +
    'export const shippedResourcePermissions = ' +
    JSON.stringify(permissionIds) +
    ' as const;\n' +
    'export const shippedApplicationDomains = {' +
    [...applicationDomains].map(([name, source]) => JSON.stringify(name) + ':' + source).join(',') +
    '} as const;\n' +
    'export const shippedSessionToolPermissions = ' +
    JSON.stringify(Object.fromEntries(sessionToolPermissions)) +
    ' as const;\n' +
    'export const shippedApplicationToolPermissions = ' +
    JSON.stringify(Object.fromEntries(applicationToolPermissions)) +
    ' as const;\n',
  { ...(await resolveConfig(permissionTarget)), parser: 'typescript' }
);
if (checkOnly) {
  if ((await readFile(permissionTarget, 'utf8').catch(() => '')) !== permissionsSource)
    throw new Error('Plugin permission declarations are stale; run npm run bundles:build');
} else await writeFile(permissionTarget, permissionsSource);

async function writeRuntimePolicy(file, declaration, value) {
  const path = resolve(root, 'packages/agent-runtime/src', file);
  const source = await format(
    '// Generated by build-plugin-bundles.mjs from shipped plugin declarations.\n' +
      `export const ${declaration} = Object.freeze(${JSON.stringify(value)});\n`,
    { ...(await resolveConfig(path)), parser: 'typescript' }
  );
  if (checkOnly) {
    if ((await readFile(path, 'utf8').catch(() => '')) !== source)
      throw new Error(`${file} is stale; run npm run bundles:build`);
  } else await writeFile(path, source);
}
await writeRuntimePolicy(
  'execution/goal-operations.generated.ts',
  'goalOperationVersions: Readonly<Record<string,string>>',
  Object.fromEntries(goalOperations)
);

const tokens = z.array(z.string().min(1)).min(1);
const imageRule = z.strictObject({
  order: z.int().default(0),
  tools: z.array(toolId).min(1),
  all: tokens.optional(),
  any: tokens.optional(),
  imagePath: z.literal(true).optional(),
  attachment: z.literal(true).optional(),
  hint: z.string().min(1).optional()
});
const guidance = [];
const imageTools = new Set();
for (const file of globSync('*/image-guidance.json', { cwd: modules }).sort()) {
  const rules = z
    .array(imageRule)
    .parse(JSON.parse(await readFile(resolve(modules, file), 'utf8')));
  for (const rule of rules) {
    if (!(rule.all || rule.any) || !(rule.hint || rule.attachment))
      throw Error('Incomplete image guidance: ' + file);
    for (const tool of rule.tools) {
      if (imageTools.has(tool)) throw Error('Duplicate image guidance: ' + tool);
      imageTools.add(tool);
    }
    guidance.push(rule);
  }
}
await writeRuntimePolicy(
  'image-guidance.generated.ts',
  'imageGuidance: readonly {tools: readonly string[]; all?: readonly string[]; any?: readonly string[]; imagePath?: boolean; attachment?: boolean; hint?: string; order: number}[]',
  guidance.sort((a, b) => a.order - b.order)
);

// Replay needs the tool roles without importing or executing a plugin in the runtime.
const planEvidence = new Set();
for (const file of providers.get('server/tool.catalog')?.files ?? []) {
  const source = await readFile(resolve(root, file), 'utf8');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ES2023, true);
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && node.name.text === 'planEvidence') {
      const entry = node.parent;
      const list = entry.parent;
      const id = entry.properties.find((field) => field.name?.text === 'id')?.initializer;
      if (
        !ts.isArrayLiteralExpression(list) ||
        !ts.isPropertyAssignment(list.parent) ||
        list.parent.name.text !== 'capabilities' ||
        entry.properties.length !== 2 ||
        node.initializer.kind !== ts.SyntaxKind.TrueKeyword ||
        !id ||
        !ts.isStringLiteral(id) ||
        planEvidence.has(id.text)
      )
        throw new Error('Invalid or duplicate plan evidence declaration: ' + file);
      planEvidence.add(toolId.parse(id.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
}
await writeRuntimePolicy(
  'domain/plan-evidence.generated.ts',
  'planEvidenceTools: readonly string[]',
  [...planEvidence].sort()
);
