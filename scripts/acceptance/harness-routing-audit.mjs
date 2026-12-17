import { globSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest } from '@keeco/imports/manifest';
import { manifestContract } from '../../packages/imports/dist/local-preview/manifest-contracts.js';

const modules = fileURLToPath(new URL('../../packages/plugins/src/modules/', import.meta.url));

function readSource(file) {
  if (realpathSync(file) !== file) throw Error('Unexpected link in plugin source ' + file);
  return readFileSync(file, 'utf8');
}

export function routingDeclarations() {
  const declarations = new Map();
  for (const name of globSync('**/keeco.yaml', { cwd: modules }).sort()) {
    const path = join(modules, name);
    const { resources } = parseManifest(readSource(path));
    const cache = new Map();
    for (const resource of resources.values()) {
      if (!Object.keys(resource.spec.operations ?? {}).length) continue;
      const id = resource.metadata.name;
      if (declarations.has(id)) throw Error('Ambiguous routing module ' + id);
      const contract = manifestContract(resource, (file) => {
        if (!/^schemas\/[\w.-]+\.json$/.test(file)) throw Error('Unexpected schema path ' + file);
        if (!cache.has(file)) cache.set(file, JSON.parse(readSource(join(dirname(path), file))));
        return cache.get(file);
      });
      const {
        displayName,
        summary,
        tags,
        translations,
        capabilityGroups,
        publicActions,
        capabilities
      } = contract;
      declarations.set(id, {
        id,
        displayName,
        summary,
        tags,
        translations,
        capabilityGroups,
        publicActions,
        capabilities
      });
    }
  }
  if (!declarations.size) throw Error('No routing declarations found');
  return [...declarations.keys()].sort().map((id) => declarations.get(id));
}

const baselineFile = new URL('./harness-routing-audit-baseline.json', import.meta.url);
const normalized = (s) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ');

export function auditRouting(
  declarations,
  baseline = JSON.parse(readFileSync(baselineFile, 'utf8'))
) {
  const issues = [];
  const counts = {
    modules: declarations.length,
    operations: 0,
    titleMatchesName: 0,
    duplicateDescriptions: 0,
    ungroupedModules: 0,
    missingChineseTitle: 0,
    missingEnglishTitle: 0,
    withInput: 0,
    definitionOver8KiB: 0
  };
  for (const { id, capabilities, publicActions = [], capabilityGroups = [] } of declarations) {
    counts.operations += capabilities.length;
    if (capabilities.length >= 8 && !capabilityGroups.length) {
      counts.ungroupedModules++;
      issues.push('groups ' + id);
    }
    const titles = new Map();
    for (const action of publicActions) {
      for (const name of [action.id, ...(action.implementations ?? [])])
        titles.set(
          name,
          Object.values(action.translations ?? {}).map((copy) => copy.title)
        );
    }
    const descriptions = new Map();
    for (const { id: name, title, description, input } of capabilities) {
      if (normalized(title) === name) {
        counts.titleMatchesName++;
        issues.push('title ' + id + '/' + name);
      }
      const labels = [title, ...(titles.get(name) ?? [])].filter(
        (text) => normalized(text) !== name
      );
      if (!labels.some((text) => /\p{Script=Han}/u.test(text))) counts.missingChineseTitle++;
      if (!labels.some((text) => /[a-z]/i.test(text) && !/\p{Script=Han}/u.test(text)))
        counts.missingEnglishTitle++;
      const key = normalized(description);
      if (!descriptions.has(key)) descriptions.set(key, []);
      descriptions.get(key).push(name);
      if (input !== undefined) {
        counts.withInput++;
        const definition = { name, description, parameters: input };
        if (Buffer.byteLength(JSON.stringify(definition)) > 8192) counts.definitionOver8KiB++;
      }
    }
    for (const names of descriptions.values()) {
      if (names.length < 2) continue;
      counts.duplicateDescriptions += names.length;
      // A resolved collision must not hide a different collision in the same module.
      names.sort();
      for (let i = 0; i < names.length; i++)
        for (const other of names.slice(i + 1))
          issues.push('description ' + id + '/' + names[i] + ' ' + other);
    }
  }
  issues.sort();
  const allowed = new Set(baseline);
  const current = new Set(issues);
  const added = issues.filter((row) => !allowed.has(row));
  const resolved = baseline.filter((row) => !current.has(row));
  return { counts, issues, added, resolved };
}

if (import.meta.main) {
  const flags = process.argv.slice(2);
  if (flags.length && (flags.length !== 1 || flags[0] !== '--prune'))
    throw Error('Expected --prune or no arguments');
  const { issues, ...report } = auditRouting(routingDeclarations());
  console.log(JSON.stringify(report, null, 2));
  if (report.added.length) process.exitCode = 1;
  else if (flags.length && report.resolved.length)
    writeFileSync(baselineFile, JSON.stringify(issues, null, 2) + '\n');
}
