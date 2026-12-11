// The permission plugin classes a tool by what it can change
// (packages/plugins/src/modules/permission-control/classification.ts). A tool
// declared with a literal id and a sideEffect must have a row there, so that a
// new tool's permission behaviour is chosen rather than inherited from a default.
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TABLE = 'packages/plugins/src/modules/permission-control/classification.ts';
const SKIP = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$|\.generated\.ts$/;
// Fixtures of the execution target's own protocol tests.
const FIXTURES = new Set(['test.echo', 'test.fail', 'test.side-effects']);
const DECLARATION = /\bid:\s*'([a-z][\w-]*(?:\.[\w-]+)+)',[^{}]*?\bsideEffect:/g;

async function sources(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'client') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await sources(path, out);
    else if (/\.tsx?$/.test(entry.name) && !SKIP.test(entry.name)) out.push(path);
  }
  return out;
}

const roots = [];
for (const group of ['packages', 'apps'])
  for (const entry of await readdir(join(ROOT, group), { withFileTypes: true }))
    if (entry.isDirectory())
      roots.push(join(ROOT, group, entry.name, 'src'), join(ROOT, group, entry.name, 'host'));

const classed = new Set(
  [...(await readFile(join(ROOT, TABLE), 'utf8')).matchAll(/^ {2}'([^']+)': '\w+',?$/gm)].map(
    (match) => match[1]
  )
);
const missing = [];
for (const root of roots)
  for (const file of await sources(root)) {
    const text = await readFile(file, 'utf8');
    if (!text.includes('sideEffect')) continue;
    for (const match of text.matchAll(DECLARATION))
      if (!classed.has(match[1]) && !FIXTURES.has(match[1]))
        missing.push(`${relative(ROOT, file)}: ${match[1]}`);
  }

if (missing.length) {
  console.error(`Tools without a permission class in ${TABLE}:`);
  for (const line of missing) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`tool classes: ${classed.size} classed`);
