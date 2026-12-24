// A built-in skill is only text. Nothing fails when the model cannot reach it,
// cannot open what it points to, or is told to use a tool that is gone, so each
// of those is checked here:
//
//   - a companion file the skill names exists, and every reference is named;
//   - a plugin manifest declares the skill, or its module loads it by name;
//   - the model may load it. A packaged skill has no other entry;
//   - a tool it names is a tool the product defines.
import { globSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODULES = join(ROOT, 'packages/plugins/src/modules');
// Instructions compiled into another program instead of being published as a skill.
const EMBEDDED = new Set(['klein/compiler/engine/SKILL.md']);

const COMPANION = /(?<![\w/.-])((?:references|scripts|assets)\/[\w./-]*[\w-])/g;
const NAMED = /`([a-z][a-zA-Z-]*(?:\.[a-zA-Z_-]+)+)`/g;
const FILE_NAME = /\.(?:json|md|yaml|docx|xlsx|pptx|pdf)$/;
const LITERAL = /['"]([a-z][a-zA-Z-]*(?:\.[a-zA-Z_-]+)+)['"]/g;
const MANIFEST_NAME = /(?:^\s*|\bname: )([a-z][a-zA-Z-]*(?:\.[a-zA-Z_-]+)+)(?::|\s*$)/gm;

const read = (path) => readFileSync(path, 'utf8');
const all = (text, pattern) => new Set([...text.matchAll(pattern)].map((match) => match[1]));

const manifests = globSync('**/keeco.yaml', { cwd: MODULES }).map((file) => ({
  dir: dirname(file),
  text: read(join(MODULES, file))
}));
const classes = read(join(MODULES, 'permission-control/classification.ts'));
const defined = all(classes, LITERAL);
for (const { text } of manifests) for (const name of all(text, MANIFEST_NAME)) defined.add(name);
for (const operation of read(join(ROOT, 'packages/office/src/arguments.ts'))
  .match(/OPERATIONS[^=]*= \[([^\]]+)\]/)[1]
  .matchAll(/'(\w+)'/g))
  defined.add('office.' + operation[1]);
const sources = globSync('**/*.ts', { cwd: MODULES })
  .filter((file) => !/\.(?:test|generated)\.ts$|(?:^|\/)(?:client|tests)\//.test(file))
  .map((file) => ({ module: file.split('/')[0], text: read(join(MODULES, file)) }));
const catalog = join(ROOT, 'packages/plugins/src/libraries/catalog');
for (const { text } of [
  ...sources,
  ...globSync('**/*.ts', { cwd: catalog }).map((file) => ({ text: read(join(catalog, file)) }))
])
  for (const match of text.matchAll(/\b(?:id|name): '([^']+\.[^']+)'/g)) defined.add(match[1]);
const namespaces = new Set([...defined].map((name) => name.split('.')[0]));

const problems = [];
let checked = 0;
for (const file of globSync('**/SKILL.md', { cwd: MODULES }).sort()) {
  if (EMBEDDED.has(file)) continue;
  checked++;
  const dir = dirname(join(MODULES, file));
  const skill = read(join(MODULES, file));
  const references = globSync('references/**/*.*', { cwd: dir });
  const text = [
    skill,
    ...references.filter((path) => /\.(?:md|txt)$/.test(path)).map((path) => read(join(dir, path)))
  ].join('\n');
  const report = (message) => problems.push(`${relative(ROOT, join(MODULES, file))}: ${message}`);

  const companions = all(text, COMPANION);
  for (const path of companions) if (!existsSync(join(dir, path))) report(`${path} does not exist`);
  for (const path of references)
    if (!text.includes(path)) report(`nothing tells the model to read ${path}`);

  const name = /^name: (.+)$/m.exec(skill)?.[1];
  if (
    !manifests.some(({ dir, text }) => text.includes(relative(dir, file))) &&
    !sources.some(
      ({ module, text }) =>
        file.startsWith(module + '/') && text.includes('SKILL.md') && text.includes(name)
    )
  )
    report('no plugin manifest declares it and its module does not load it');

  if (/^disable-model-invocation: true$/m.test(skill))
    report('the model may not load it, and nothing else does');

  for (const tool of all(text, NAMED))
    if (namespaces.has(tool.split('.')[0]) && !defined.has(tool) && !FILE_NAME.test(tool))
      report(`${tool} is not a tool the product defines`);
}

if (problems.length) {
  console.error('Skills the model cannot use as written:');
  for (const line of problems) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`skills: ${checked} checked`);
