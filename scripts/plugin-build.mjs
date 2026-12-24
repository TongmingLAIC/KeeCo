import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { posix, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readShippedPlugins } from './check-plugin-platforms.mjs';
import { ownerOf } from './lib/plugin-dependencies.mjs';

const base = 'packages/plugins/';
const modules = base + 'src/modules/';
const releases = './dist/releases/';
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const values = (entry) => (typeof entry === 'string' ? [entry] : Object.values(entry));
const released = (entry) => values(entry).some((path) => path.startsWith(releases));
const moduleOwner = (path) => ownerOf(path.replace(/^\.\/(?:src|dist)\/modules\//, modules));

function local(path) {
  if (
    !/^\.\/[\w.-]+(?:\/[\w.-]+)*$/.test(path) ||
    path.split('/').includes('..') ||
    posix.normalize(path) !== path.slice(2)
  )
    throw new Error('Invalid plugin build path ' + path);
  return path.slice(2);
}

export function pluginBuildIndex(root, shipped) {
  const directory = resolve(root, base);
  const manifest = read(resolve(directory, 'package.json'));
  const tsconfig = read(resolve(directory, 'tsconfig.json'));
  const packages = read(resolve(root, 'package-lock.json')).packages;
  // The lock records which names belonged to projects whose directories have just been removed.
  const prior = new Set(
    Object.entries(packages)
      .filter(
        ([path]) => path.startsWith(modules) && path.slice(modules.length).split('/').length === 2
      )
      .map(([, pkg]) => pkg.name)
  );
  const projects = [];
  const declarations = new Map();
  const owners = new Set();
  for (const name of globSync(['src/modules/*', 'src/modules/system/*/*'], {
    cwd: directory,
    withFileTypes: true
  })) {
    if (!name.isDirectory()) continue;
    const path = relative(resolve(root, modules), resolve(name.parentPath, name.name)).replaceAll(
      '\\',
      '/'
    );
    if (path !== 'system') owners.add(path);
  }
  for (const owner of [...owners].sort()) {
    const folder = resolve(root, modules, owner);
    const path = resolve(folder, 'plugin.build.json');
    const declaration = existsSync(path) ? read(path) : {};
    declarations.set(owner, declaration);
    for (const file of globSync('*/tsconfig.json', { cwd: folder }).sort()) {
      const name = posix.dirname(file.replaceAll('\\', '/'));
      const pkgFile = resolve(folder, name, 'package.json');
      if (!existsSync(pkgFile)) continue;
      const pkg = read(pkgFile);
      if (
        typeof pkg.name !== 'string' ||
        !/^(?:@[a-z0-9_.-]+\/)?[a-z0-9-][a-z0-9._-]*$/.test(pkg.name) ||
        !pkg.version ||
        projects.some((item) => item.name === pkg.name) ||
        Object.entries(packages).some(
          ([path, other]) =>
            !path.startsWith(modules) && !path.includes('node_modules/') && other.name === pkg.name
        )
      )
        throw new Error('Invalid or duplicate plugin workspace: ' + pkgFile);
      projects.push({
        owner,
        path: 'src/modules/' + owner + '/' + name,
        name: pkg.name,
        version: pkg.version,
        standalone: declaration.standalone?.includes(name) ?? false
      });
    }
  }
  const entries = new Map();
  function add(owner, key, value) {
    local(key);
    if (
      entries.has(key) ||
      (Object.hasOwn(manifest.exports, key) &&
        !released(manifest.exports[key]) &&
        !values(manifest.exports[key]).every((path) => moduleOwner(path) === owner))
    )
      throw new Error('Conflicting plugin package export ' + key);
    entries.set(key, { owner, value });
  }
  for (const { packageFile } of shipped) {
    const owner = ownerOf(packageFile);
    const prefix = posix.dirname(packageFile.slice(base.length)) + '/';
    const pkg = read(resolve(root, packageFile));
    const dist = releases + local(pkg.keeco.runtime.bundle.entry) + '/';
    for (const [key, entry] of Object.entries(pkg.exports)) {
      if (entry === './package.json') add(owner, key, dist + 'package.json');
      else if (entry.browser && !entry['keeco-source']) {
        const paths = Object.entries(entry).map(([condition, file]) => {
          const path = prefix + local(file);
          if (!existsSync(resolve(directory, path)))
            throw new Error('Missing browser export: ' + path);
          return [condition, './' + path];
        });
        add(owner, key, Object.fromEntries(paths));
      } else if (entry['keeco-source']) {
        const source = prefix + local(entry['keeco-source']);
        if (!source.endsWith('.ts') || !existsSync(resolve(directory, source)))
          throw new Error('Missing plugin entry point for ' + key + ': ' + source);
        const conditions = {
          'keeco-source': './' + source,
          types: './' + source.replace(/^src\//, 'dist/').replace(/\.ts$/, '.d.ts'),
          ...(entry.browser ? { browser: './' + prefix + local(entry.browser) } : {}),
          import: dist + local(entry.import)
        };
        // Conditional exports are resolved in insertion order.
        const keys = Object.keys(manifest.exports[key] ?? {});
        add(
          owner,
          key,
          keys.length === Object.keys(conditions).length &&
            keys.every((k) => Object.hasOwn(conditions, k))
            ? Object.fromEntries(keys.map((k) => [k, conditions[k]]))
            : conditions
        );
      }
    }
  }
  for (const [owner, decl] of declarations)
    for (const [key, target] of Object.entries(decl.aliases ?? {})) {
      const entry = entries.get(target);
      if (!entry || entry.owner !== owner) throw new Error('Missing local plugin export ' + target);
      add(owner, key, entry.value);
    }
  return { manifest, tsconfig, projects, prior, owners, entries };
}

function syncList(previous, items, key) {
  const missing = new Map(items.map((item) => [key(item), item]));
  const kept = previous.filter((item) => missing.delete(key(item)));
  return kept.concat([...missing.values()]);
}

export function exportOwner(index, key, value) {
  return index.entries.get(key)?.owner ?? values(value).map(moduleOwner).find(Boolean);
}

export function renderPluginBuild(index, removed) {
  const { manifest, tsconfig, projects, prior, owners, entries } = index;
  const keep = (owner) => owner !== removed;
  const exported = new Map();
  for (const [key, entry] of Object.entries(manifest.exports)) {
    if (released(entry) || entries.has(key)) {
      const next = entries.get(key);
      if (next && keep(next.owner)) exported.set(key, next.value);
    } else if (
      values(entry).every((path) => {
        const owner = moduleOwner(path);
        return !owner || owner.includes('*') || (owners.has(owner) && keep(owner));
      })
    )
      exported.set(key, entry);
  }
  for (const [key, entry] of entries) if (keep(entry.owner)) exported.set(key, entry.value);
  const selected = projects.filter((entry) => keep(entry.owner));
  const dependencies = { ...manifest.dependencies };
  const managed = new Set([...prior, ...projects.map((item) => item.name)]);
  for (const name of managed)
    if (!selected.some((item) => !item.standalone && item.name === name)) delete dependencies[name];
  for (const item of selected) if (!item.standalone) dependencies[item.name] = item.version;
  const references = syncList(
    tsconfig.references,
    [
      ...tsconfig.references.filter(({ path }) => !path.startsWith('./src/modules/')),
      ...selected.map(({ path }) => ({ path: './' + path }))
    ],
    (item) => item.path
  );
  const exclude = syncList(
    tsconfig.exclude,
    [
      ...tsconfig.exclude.filter((path) => !/^src\/modules\/[\w.-]+\/[\w.-]+\/\*\*$/.test(path)),
      ...selected.map(({ path }) => path + '/**')
    ],
    (item) => item
  );
  return {
    manifest: { ...manifest, exports: Object.fromEntries(exported), dependencies },
    tsconfig: { ...tsconfig, references, exclude }
  };
}

export function checkPluginBuild(index) {
  const { manifest, tsconfig } = renderPluginBuild(index);
  if (!isDeepStrictEqual(index.manifest, manifest) || !isDeepStrictEqual(index.tsconfig, tsconfig))
    throw new Error(
      'Stale plugin exports or project references. Run npm run plugins:sync before updating the lockfile.'
    );
}

export async function syncPluginBuild(root, write = false) {
  const index = pluginBuildIndex(root, await readShippedPlugins(root));
  if (write) {
    const { format, resolveConfig } = await import('prettier');
    const { manifest, tsconfig } = renderPluginBuild(index);
    for (const [file, value, previous] of [
      ['package.json', manifest, index.manifest],
      ['tsconfig.json', tsconfig, index.tsconfig]
    ]) {
      if (isDeepStrictEqual(value, previous)) continue;
      const filepath = resolve(root, base, file);
      const content = await format(JSON.stringify(value), {
        ...(await resolveConfig(filepath)),
        filepath
      });
      if (!isDeepStrictEqual(read(filepath), previous))
        throw new Error('File changed during sync: ' + file);
      writeFileSync(filepath, content);
    }
  } else checkPluginBuild(index);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await syncPluginBuild(resolve(import.meta.dirname, '..'), process.argv.includes('--write'));
