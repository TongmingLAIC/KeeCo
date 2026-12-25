// The kernel offers plugins standard capabilities (packages/kernel-api) and knows
// nothing about any plugin. A plugin keeps its business to itself and reaches the
// machine only through those capabilities.
//
// Every packages/*/package.json names its layer in keeco.tier:
//   contract   types, schemas and interfaces; depends on contracts only
//   kernel     depends on contracts and the kernel
//   domain     the business of one or more plugins
// Contract and kernel packages, the applications in apps/ and src/client are the host.
//
// scripts/kernel-boundary.json records where the sources still cross the boundary:
//   dependencies   host files importing a plugin, a plugin library or a domain package
//   operations     host files naming a plugin's operations (distinct ids per namespace)
//   vendors        host files naming the vendor of an external integration
//   tables         host SQL on a plugin's tables
//   hostHandled    operations a manifest leaves to the host (availability: host)
//   resources      plugins opening the database, an HTTP server, processes or files
//   kernelTables   plugin SQL on the kernel's tables
// More than recorded fails. Less fails too, until the record is lowered.
//
//   node scripts/check-kernel-boundary.mjs            check
//   node scripts/check-kernel-boundary.mjs --update   rewrite the record after removing
//                                                     or moving a use; refuses to raise a total
import ts from 'typescript';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAllDocuments } from 'yaml';
import {
  extractModuleReferences,
  isSourceFileName,
  literalText,
  parseSource,
  relPath,
  walkFiles
} from './lib/ast-imports.mjs';
import { ownerOf } from './lib/plugin-dependencies.mjs';

const RECORD = 'scripts/kernel-boundary.json';
const TIERS = ['contract', 'kernel', 'domain'];
const APPS = ['apps/api/src', 'apps/cli/src', 'apps/desktop/src', 'apps/mobile/host'];
const CLIENT = 'src/client';
const MODULES = 'packages/plugins/src/modules/';
const LIBRARIES = 'packages/plugins/src/libraries/';
const SKIPPED = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$|\.generated\.ts$|(?:^|\/)tests?\//;
const RESOURCES = [
  ['database', /^(?:pg|better-sqlite3|node:sqlite|@keeco\/storage)(?:\/|$)/],
  ['http server', /^@?fastify(?:\/|$)/],
  ['processes', /^(?:node:)?child_process$/],
  ['file system', /^(?:node:)?fs(?:\/|$)/]
];
const SQL_TABLE = /\b(?:FROM|INTO|UPDATE|JOIN)\s+["`]?([a-z]\w*)/g;
const CREATED_TABLE = /CREATE TABLE (?:IF NOT EXISTS )?([a-z]\w*)|defineTable\(\{\s*name: '(\w+)'/g;
// Plugin tables whose SQLite schema is still in the shared schema package.
const PLUGIN_SCHEMAS = new Set(
  ['data', 'meeting', 'meeting-agenda', 'office-templates', 'whiteboard'].map(
    (name) => `packages/local-schema/src/${name}.ts`
  )
);
// Everyday words: a cursor also pages through a list, and mail is not one vendor.
const GENERIC_VENDORS = new Set(['cursor', 'mail']);

const ADVICE = {
  dependencies: 'the host must not depend on a plugin or its business',
  operations: 'implement the operation in its plugin',
  vendors: 'a vendor belongs to its plugin',
  tables: 'only the owning plugin reads and writes its tables',
  hostHandled: 'implement the operation in its plugin',
  resources: 'use a capability of packages/kernel-api',
  kernelTables: 'use a capability of packages/kernel-api'
};

async function readPackages(rootDir, failures) {
  const tiers = new Map();
  const manifests = [];
  for (const entry of await readdir(join(rootDir, 'packages'), { withFileTypes: true })) {
    const file = `packages/${entry.name}/package.json`;
    const text = await readFile(join(rootDir, file), 'utf8').catch(() => null);
    if (!text) continue;
    const manifest = JSON.parse(text);
    const tier = manifest.keeco?.tier;
    if (!TIERS.includes(tier))
      failures.push(`${file} must name its layer in keeco.tier: ${TIERS.join(', ')}`);
    tiers.set(manifest.name, tier);
    manifests.push({ file, tier, manifest });
  }
  for (const { file, tier, manifest } of manifests)
    if (tier === 'contract')
      for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }))
        if (name.startsWith('@keeco/') && tiers.get(name) !== 'contract')
          failures.push(`${file} is a contract and must not depend on ${name}`);
  return { tiers, roots: manifests.map(({ file, tier }) => [`${posix.dirname(file)}/src`, tier]) };
}

async function readPluginManifests(rootDir) {
  const operations = new Set();
  const vendors = [];
  const hostHandled = {};
  for (const file of await walkFiles(join(rootDir, MODULES)).catch(() => [])) {
    const path = relPath(rootDir, file);
    if (posix.basename(path) !== 'keeco.yaml') continue;
    const directory = posix.basename(posix.dirname(path));
    const documents = parseAllDocuments(await readFile(file, 'utf8'), { logLevel: 'silent' });
    for (const document of documents) {
      const { kind, metadata, spec } = document.toJS() ?? {};
      const vendor =
        kind === 'Agent'
          ? path.startsWith(`${MODULES}external-agents/`)
          : kind === 'Plugin' && metadata.section === 'apps';
      if (vendor && !GENERIC_VENDORS.has(directory)) {
        const title = /\p{Script=Han}/u.test(metadata.title) ? `|${metadata.title}` : '';
        const pattern = new RegExp(directory.replaceAll('-', '[-_ ]?') + title, 'i');
        vendors.push([directory, pattern]);
      }
      if (kind !== 'Plugin') continue;
      for (const [id, operation] of Object.entries(spec?.operations ?? {})) {
        operations.add(id);
        if (operation.availability === 'host') add(hostHandled, path, 'operations');
      }
    }
  }
  return { operations, vendors, hostHandled };
}

const add = (record, path, unit, count = 1) => {
  (record[path] ??= {})[unit] = (record[path][unit] ?? 0) + count;
};
const mark = (record, path, unit) => {
  (record[path] ??= {})[unit] = 1;
};

/** The dependency to record for an import by a host file, or null when it may stay. */
function crossing(specifier, composes, tiers) {
  const [scope, base, ...rest] = specifier.split('/');
  if (scope !== '@keeco' || tiers.get(`@keeco/${base}`) !== 'domain') return null;
  if (base !== 'plugins') return `@keeco/${base}`;
  if (rest[0] === 'composition' && rest[1] === 'libraries')
    return `@keeco/plugins/libraries/${rest[2]}`;
  // An application finds its plugins through these; the kernel must not know them.
  if (composes && [undefined, 'composition', 'catalog'].includes(rest[0])) return null;
  return ['@keeco/plugins', ...rest.slice(0, 2)].join('/');
}

function visitText(source, visit) {
  const walk = (node) => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isJsxText(node))
      visit(node.text, false);
    const literal = literalText(node);
    if (literal) visit(literal.text, !literal.dynamic);
    ts.forEachChild(node, walk);
  };
  walk(source);
}

const pluginOf = (path) =>
  path.startsWith(LIBRARIES)
    ? LIBRARIES + path.slice(LIBRARIES.length).split('/')[0]
    : MODULES + ownerOf(path);

export async function collectKernelBoundary(rootDir) {
  const failures = [];
  const { tiers, roots } = await readPackages(rootDir, failures);
  const { operations, vendors, hostHandled } = await readPluginManifests(rootDir);
  const found = {
    dependencies: {},
    operations: {},
    vendors: {},
    tables: {},
    hostHandled,
    resources: {},
    kernelTables: {}
  };
  const tables = { contract: new Set(), kernel: new Set(), domain: new Set() };
  const files = [];
  await Promise.all(
    [...roots, ...[...APPS, CLIENT].map((root) => [root, 'app'])].map(async ([root, tier]) => {
      for (const file of await walkFiles(join(rootDir, root)).catch(() => [])) {
        const path = relPath(rootDir, file);
        if (!isSourceFileName(file) || SKIPPED.test(path)) continue;
        const text = await readFile(file, 'utf8');
        const owned = tables[PLUGIN_SCHEMAS.has(path) ? 'domain' : tier];
        for (const [, created, defined] of text.matchAll(CREATED_TABLE))
          owned?.add(created ?? defined);
        files.push({ path, text, tier });
      }
    })
  );
  for (const table of tables.domain) tables.kernel.delete(table);

  for (const { path, text, tier } of files) {
    const recordSql = (record, owned) => {
      for (const [, table] of text.matchAll(SQL_TABLE))
        if (owned.has(table)) add(record, path, table);
    };
    if (tier === 'domain') {
      const plugin = path.startsWith(MODULES) || path.startsWith(LIBRARIES);
      if (!plugin || path.includes('/client/')) continue;
      recordSql(found.kernelTables, tables.kernel);
      for (const { specifier } of extractModuleReferences(parseSource(path, text)))
        for (const [resource, pattern] of RESOURCES)
          if (specifier && pattern.test(specifier)) mark(found.resources, pluginOf(path), resource);
      continue;
    }
    if (!PLUGIN_SCHEMAS.has(path)) recordSql(found.tables, tables.domain);
    const source = parseSource(path, text);
    // The browser reaches plugins through their client entries; check-boundaries.mjs guards it.
    if (!path.startsWith(CLIENT))
      for (const { specifier } of extractModuleReferences(source)) {
        if (!specifier) continue;
        const name = specifier.split('/', 2).join('/');
        if (tier === 'contract' && tiers.has(name) && tiers.get(name) !== 'contract')
          failures.push(`${path} is in a contract and must not import ${specifier}`);
        const dependency = crossing(specifier, tier === 'app', tiers);
        if (dependency) mark(found.dependencies, path, dependency);
      }
    const named = new Set();
    const mentioned = vendors.filter(([, pattern]) => pattern.test(text) || pattern.test(path));
    visitText(source, (value, literal) => {
      if (literal && operations.has(value)) named.add(value);
      for (const [vendor, pattern] of mentioned)
        if (pattern.test(value)) mark(found.vendors, path, vendor);
    });
    for (const id of named) add(found.operations, path, id.split('.', 1)[0]);
    for (const [vendor, pattern] of mentioned)
      if (pattern.test(path)) mark(found.vendors, path, vendor);
  }
  return { found, failures };
}

const totals = (record = {}) => {
  const sums = {};
  for (const units of Object.values(record))
    for (const [unit, count] of Object.entries(units)) sums[unit] = (sums[unit] ?? 0) + count;
  return sums;
};

/** The totals that grew; moving a use to another file changes none. */
export const raisedTotals = (found, recorded) =>
  Object.entries(found).flatMap(([rule, record]) => {
    const before = totals(recorded[rule]);
    return Object.entries(totals(record))
      .filter(([unit, count]) => count > (before[unit] ?? 0))
      .map(([unit, count]) => `${rule}: ${unit} grew from ${before[unit] ?? 0} to ${count}`);
  });

export async function runKernelBoundaryCheck(rootDir, recorded) {
  const { found, failures } = await collectKernelBoundary(rootDir);
  for (const [rule, record] of Object.entries(found)) {
    const before = recorded[rule] ?? {};
    for (const path of new Set([...Object.keys(record), ...Object.keys(before)]))
      for (const unit of new Set(Object.keys({ ...record[path], ...before[path] }))) {
        const count = record[path]?.[unit] ?? 0;
        const allowed = before[path]?.[unit] ?? 0;
        if (count > allowed)
          failures.push(`${path}: ${rule}: ${unit} ${count}, recorded ${allowed}; ${ADVICE[rule]}`);
        else if (count < allowed)
          failures.push(
            `${path}: ${rule}: ${unit} ${count}, recorded ${allowed}; lower the record with --update`
          );
      }
  }
  return { found, failures };
}

const sorted = (value) =>
  typeof value === 'object'
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, sorted(value[key])])
      )
    : value;
const summary = (found) =>
  Object.entries(found)
    .map(([rule, record]) => {
      const sum = Object.values(totals(record)).reduce((total, count) => total + count, 0);
      return `${rule} ${sum} in ${Object.keys(record).length}`;
    })
    .join(', ');

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const recordPath = join(rootDir, RECORD);
  const recorded = JSON.parse(await readFile(recordPath, 'utf8'));
  const { found, failures } = await runKernelBoundaryCheck(rootDir, recorded);
  const update = process.argv.includes('--update');
  const problems = update ? raisedTotals(found, recorded) : failures;
  if (problems.length) {
    console.error(`kernel boundary: ${update ? 'the record only goes down' : 'check failed'}`);
    for (const problem of problems) console.error(`  ${problem}`);
    process.exitCode = 1;
  } else if (update) {
    const { format, resolveConfig } = await import('prettier');
    const note = 'Generated by scripts/check-kernel-boundary.mjs --update';
    const text = JSON.stringify({ note, ...sorted(found) });
    const options = { ...(await resolveConfig(recordPath)), filepath: recordPath };
    await writeFile(recordPath, await format(text, options));
    console.log(`kernel boundary: record written: ${summary(found)}`);
  } else console.log(`kernel boundary: ok; still recorded: ${summary(found)}`);
}
