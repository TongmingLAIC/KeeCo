// Client pages read what the host offers from the host capability table.
//
// A client source file may call hasMobileNativeCarrier or name the
// 'local-owner' principal kind only inside the modules that own the answer:
// the transport and wire contract (src/client/shared/api), the capability table
// (src/client/shared/host/hostCapabilities.ts) and, for
// the principal kind, the identity module (src/client/shared/auth). Any other
// file needs a record in scripts/host-capabilities.json and may not read more
// often than recorded. A new question belongs in the table (hostCapability)
// or behind isLocalOwner.
//
// A module the mobile UI replaces with a stand-in names the capability the
// mobile host lacks; the table must agree.
//
//   node scripts/check-host-capabilities.mjs            check
//   node scripts/check-host-capabilities.mjs --update   rewrite the record after
//                                                       removing a read
import ts from 'typescript';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isSourceFileName, parseSource, relPath, walkFiles } from './lib/ast-imports.mjs';

const RECORD = 'scripts/host-capabilities.json';
const TABLE = 'src/client/shared/host/hostCapabilities.ts';
const CLIENT_ROOT = 'src/client/';
const PLUGIN_ROOT = 'packages/plugins/src/modules/';
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$|(^|\/)test\//;
const CARRIER_OWNERS = ['src/client/shared/api/', 'src/client/shared/host/hostCapabilities.ts'];
const PRINCIPAL_OWNERS = [...CARRIER_OWNERS, 'src/client/shared/auth/'];

const owned = (owners, file) => owners.some((owner) => file.startsWith(owner));

export function isClientSource(file) {
  return (
    isSourceFileName(file) &&
    !TEST_FILE.test(file) &&
    (file.startsWith(CLIENT_ROOT) ||
      (file.startsWith(PLUGIN_ROOT) && file.slice(PLUGIN_ROOT.length).includes('/client/')))
  );
}

export function countHostProbes(file, text) {
  const carrier = !owned(CARRIER_OWNERS, file) && text.includes('hasMobileNativeCarrier');
  const principal = !owned(PRINCIPAL_OWNERS, file) && text.includes('local-owner');
  if (!carrier && !principal) return 0;
  let reads = 0;
  const visit = (node) => {
    if (
      carrier &&
      ts.isIdentifier(node) &&
      node.text === 'hasMobileNativeCarrier' &&
      !ts.isImportSpecifier(node.parent)
    )
      reads += 1;
    else if (principal && ts.isStringLiteralLike(node) && node.text === 'local-owner') reads += 1;
    node.forEachChild(visit);
  };
  visit(parseSource(file, text));
  return reads;
}

export async function collectHostProbes(rootDir) {
  const counts = {};
  for (const root of [CLIENT_ROOT, PLUGIN_ROOT]) {
    const files = await walkFiles(join(rootDir, root)).catch(() => []);
    for (const path of files) {
      const file = relPath(rootDir, path);
      if (!isClientSource(file)) continue;
      const reads = countHostProbes(file, await readFile(path, 'utf8'));
      if (reads > 0) counts[file] = reads;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** The boolean literals of HOST_CAPABILITIES, by host profile. */
export function readHostCapabilityTable(text) {
  const table = {};
  const unwrap = (node) =>
    ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'HOST_CAPABILITIES' &&
      node.initializer
    )
      for (const profile of unwrap(node.initializer).properties) {
        const values = (table[profile.name.text] = {});
        for (const capability of profile.initializer.properties)
          values[capability.name.text] = capability.initializer.kind === ts.SyntaxKind.TrueKeyword;
      }
    else node.forEachChild(visit);
  };
  visit(parseSource(TABLE, text));
  return table;
}

export function replacedCapabilityFailures(table, replaced) {
  return replaced.flatMap(({ original, capability }) =>
    table.mobile?.[capability] === false
      ? []
      : [
          `${original} is replaced in the mobile UI, so ${TABLE} must declare mobile.${capability} false`
        ]
  );
}

export async function runHostCapabilityCheck(rootDir, recorded) {
  const counts = await collectHostProbes(rootDir);
  const failures = [];
  for (const [file, reads] of Object.entries(counts)) {
    const limit = recorded[file];
    if (limit === undefined)
      failures.push(
        `${file} probes the host itself (${reads}) and is not recorded; read hostCapability or isLocalOwner`
      );
    else if (reads > limit)
      failures.push(
        `${file} probes the host ${reads} times, recorded ${limit}; read the new answer from the host capability table`
      );
  }
  for (const [file, limit] of Object.entries(recorded)) {
    const reads = counts[file] ?? 0;
    if (reads < limit)
      failures.push(
        `${file} is recorded with ${limit} host probes and has ${reads}; lower the record with --update`
      );
  }
  return { counts, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const recordPath = join(rootDir, RECORD);
  if (process.argv.includes('--update')) {
    const files = await collectHostProbes(rootDir);
    const body = { note: 'Generated by scripts/check-host-capabilities.mjs --update', files };
    await writeFile(recordPath, `${JSON.stringify(body, null, 2)}\n`);
    console.log(`host capabilities: record written (${Object.keys(files).length} files)`);
  } else {
    const recorded = JSON.parse(await readFile(recordPath, 'utf8')).files;
    const { counts, failures } = await runHostCapabilityCheck(rootDir, recorded);
    const { MOBILE_UI_REPLACED } =
      await import('../apps/mobile/scripts/mobile-ui-replacements.mjs');
    failures.push(
      ...replacedCapabilityFailures(
        readHostCapabilityTable(await readFile(join(rootDir, TABLE), 'utf8')),
        MOBILE_UI_REPLACED
      )
    );
    if (failures.length > 0) {
      console.error('host capabilities: the record and the sources disagree:');
      for (const failure of failures) console.error(`  ${failure}`);
      process.exitCode = 1;
    } else
      console.log(
        `host capabilities: ok; ${Object.values(counts).reduce((sum, value) => sum + value, 0)} recorded probes in ${Object.keys(counts).length} files`
      );
  }
}
