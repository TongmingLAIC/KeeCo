// Design-token ratchet for application styles.
//
// Scale and rules: docs/plans/2026-10-30-design-tokens-and-page-skeletons.md.
// Existing violations are recorded per file in scripts/style-token-baseline.json;
// a file may only keep or lower its counts. New files start at zero.
//
//   node scripts/check-style-tokens.mjs            check against the baseline
//   node scripts/check-style-tokens.mjs --update   rewrite the baseline (only after
//                                                  migrating violations away)
//
// Rules:
//   color          hex / rgb() / hsl() literals instead of --keeco-color-* tokens
//   font-size      px font sizes outside the type scale
//   font-weight    weights other than 400 / 500 / 600
//   radius         px radii outside the radius scale
//   shadow         box-shadow literals instead of --keeco-shadow-* tokens
//   important      !important
//   ant-override   .ant-* selectors outside shared components (src/client/components)
//   legacy-alias   var(--app-*) / var(--admin-*) / var(--aurora-*) references
//   breakpoint     width media queries other than the 767px / 768px boundary, and the
//                  500px / 501px form heights outside the mobile form query or its complement
//   safe-area      env(safe-area-inset-*) instead of --keeco-safe-* tokens
//
// A line containing `token-exempt` (with a reason) is skipped; exemptions are
// counted and printed so they stay reviewable.

import { readFile, readdir, writeFile } from 'node:fs/promises';
import pluginClientPaths from './lib/plugin-client-roots.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(root, 'scripts', 'style-token-baseline.json');
const update = process.argv.includes('--update');

const scanRoots = [
  'src/client/app',
  'src/client/admin',
  'src/client/shared',
  'src/client/features',
  'src/client/components'
];
const excluded = [
  /node_modules/,
  /\.generated\.css$/,
  /\/Pdf(TextLayer|Content)\.css$/,
  /\.test\.[cm]?[jt]sx?$/,
  /^src\/client\/shared\/theme\.ts$/,
  /^src\/client\/components\/basic\/themeStyle\.ts$/,
  /^src\/client\/components\/basic\/foundations\.css$/
];

const fontSizes = new Set([12, 13, 14, 15, 16, 20, 24]);
const fontWeights = new Set(['400', '500', '600', 'normal', 'inherit', 'initial', 'unset']);
const radii = new Set([0, 6, 8, 12, 20, 999]);

const rules = [
  'color',
  'font-size',
  'font-weight',
  'radius',
  'shadow',
  'important',
  'ant-override',
  'legacy-alias',
  'breakpoint',
  'safe-area'
];

async function walk(dir, files, includeExcluded = false) {
  let entries;
  try {
    entries = await readdir(path.join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist')
        await walk(rel, files, includeExcluded);
    } else if (
      (includeExcluded ? /\.(css|[cm]?[jt]sx?)$/ : /\.(css|tsx?)$/).test(entry.name) &&
      (includeExcluded || !excluded.some((re) => re.test(rel)))
    ) {
      files.push(rel);
    }
  }
}

async function collectFiles(includeExcluded = false) {
  const files = [];
  for (const dir of scanRoots) await walk(dir, files, includeExcluded);
  for (const directory of process.argv.includes('--system')
    ? []
    : pluginClientPaths.pluginClientRoots(root)) {
    // pluginClientRoots follows platform separators; keys must stay
    // forward-slash to match the persisted baseline on every host.
    await walk(directory.replaceAll('\\', '/'), files, includeExcluded);
  }
  return files.sort();
}

/** Blank out block comments while keeping line numbers. */
function stripBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
}

const colorLiteral = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g;
const legacyAlias = /var\(--(?:app|admin|aurora)-/g;

function count(text, pattern) {
  return text.match(pattern)?.length ?? 0;
}

function radiusViolations(value) {
  if (/var\(|calc\(|%/.test(value) && !/\d+px/.test(value)) return 0;
  const sizes = value.match(/-?\d*\.?\d+px/g) ?? [];
  return sizes.some((size) => !radii.has(Number.parseFloat(size))) ? 1 : 0;
}

const formQueries = new Set([
  '(max-width: 767px), (max-height: 500px) and (pointer: coarse)',
  '(min-width: 768px) and (min-height: 501px), (min-width: 768px) and (pointer: fine)'
]);

function mediaQuery(line) {
  return line
    .replace(/^.*@media\s*/, '')
    .replace(/\s*\{.*$/, '')
    .trim();
}

function scanCss(rel, source) {
  const result = Object.fromEntries(rules.map((rule) => [rule, 0]));
  let exempt = 0;
  const shared = rel.startsWith('src/client/components/');
  const raw = source.split('\n');
  const lines = stripBlockComments(source).split('\n');
  lines.forEach((line, index) => {
    if (raw[index].includes('token-exempt')) {
      exempt += 1;
      return;
    }
    result.color += count(line, colorLiteral);
    result.important += count(line, /!important/g);
    result['legacy-alias'] += count(line, legacyAlias);
    result['safe-area'] += count(line, /env\(\s*safe-area-inset-/g);
    if (line.includes('@media')) {
      for (const [, edge, size] of line.matchAll(/\((max|min)-width:\s*(\d*\.?\d+)px\)/g))
        if (Number(size) !== (edge === 'max' ? 767 : 768)) result.breakpoint += 1;
      if (/-height:\s*50[01]px/.test(line) && !formQueries.has(mediaQuery(line)))
        result.breakpoint += 1;
    }
    if (!shared && /\.ant-[a-z]/.test(line) && !/^\s*[a-z-]+\s*:/.test(line)) {
      result['ant-override'] += count(line, /\.ant-[a-z]/g);
    }
    const declaration = line.match(/^\s*([a-z-]+)\s*:\s*(.+?);?\s*$/);
    if (!declaration) return;
    const [, property, value] = declaration;
    if (property === 'font-size') {
      const px = value.match(/^(\d*\.?\d+)px/);
      if (px && !fontSizes.has(Number.parseFloat(px[1]))) result['font-size'] += 1;
    } else if (property === 'font-weight') {
      const weight = value.replace(/\s*!important/, '').trim();
      if (!weight.startsWith('var(') && !fontWeights.has(weight)) result['font-weight'] += 1;
    } else if (/^border(?:-[a-z]+)*-radius$/.test(property)) {
      result.radius += radiusViolations(value);
    } else if (property === 'box-shadow') {
      const shadow = value.replace(/\s*!important/, '').trim();
      if (
        shadow !== 'none' &&
        !/^var\(--keeco-shadow-[a-z]+(?:,\s*[^)]*)?\)$/.test(shadow) &&
        !/^var\(--ant-box-shadow[a-z-]*\)$/.test(shadow)
      ) {
        result.shadow += 1;
      }
    }
  });
  return { result, exempt };
}

function scanTs(source) {
  const result = Object.fromEntries(rules.map((rule) => [rule, 0]));
  let exempt = 0;
  for (const line of source.split('\n')) {
    if (line.includes('token-exempt')) {
      exempt += 1;
      continue;
    }
    if (/^\s*(\/\/|\*)/.test(line)) continue;
    result.color += count(line, /['"`]#[0-9a-fA-F]{3,8}['"`]|['"`](?:rgba?|hsla?)\(/g);
    result['legacy-alias'] += count(line, legacyAlias);
  }
  return { result, exempt };
}

function compact(result) {
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value > 0));
}

// Design names have no legacy allowance, including token definitions and tests.
// Persisted storage keys and protocol identifiers are separate compatibility contracts.
const namingFailures = [];
for (const rel of await collectFiles(true)) {
  const source = await readFile(path.join(root, rel), 'utf8');
  if (/--tlaic-|\btlaic-(?:appearance|advanced|settings-section)\b|tlaic:themechange/.test(source))
    namingFailures.push(rel);
}
if (namingFailures.length) {
  console.error('style tokens: use KeeCo names in design tokens, classes and theme events:');
  for (const rel of namingFailures) console.error(`  ${rel}`);
  process.exit(1);
}

const files = await collectFiles();
const current = {};
const exemptions = [];
for (const rel of files) {
  const source = await readFile(path.join(root, rel), 'utf8');
  const { result, exempt } = rel.endsWith('.css') ? scanCss(rel, source) : scanTs(source);
  const counts = compact(result);
  if (Object.keys(counts).length) current[rel] = counts;
  if (exempt) exemptions.push(`${rel} (${exempt})`);
}

const totals = Object.fromEntries(rules.map((rule) => [rule, 0]));
for (const counts of Object.values(current)) {
  for (const [rule, value] of Object.entries(counts)) totals[rule] += value;
}

if (update) {
  const body = {
    note: 'Generated by scripts/check-style-tokens.mjs --update',
    totals,
    files: current
  };
  await writeFile(baselinePath, `${JSON.stringify(body, null, 2)}\n`);
  console.log(`style tokens: baseline written (${Object.keys(current).length} files)`);
  console.log(totals);
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(await readFile(baselinePath, 'utf8')).files;
} catch {
  console.error('style tokens: missing baseline, run node scripts/check-style-tokens.mjs --update');
  process.exit(1);
}

const failures = [];
let reducible = 0;
for (const [rel, counts] of Object.entries(current)) {
  const allowed = baseline[rel] ?? {};
  for (const [rule, value] of Object.entries(counts)) {
    const limit = allowed[rule] ?? 0;
    if (value > limit) failures.push(`${rel}: ${rule} ${value} (baseline ${limit})`);
    else if (value < limit) reducible += limit - value;
  }
}
for (const [rel, counts] of Object.entries(baseline)) {
  for (const [rule, limit] of Object.entries(counts)) {
    if (!(current[rel]?.[rule] ?? 0) && limit) reducible += limit;
  }
}

if (exemptions.length) console.log(`style tokens: token-exempt lines in ${exemptions.join(', ')}`);
if (failures.length) {
  console.error('style tokens: new violations — use --keeco-* tokens:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(
  reducible
    ? `style tokens: ok; ${reducible} violations removed since baseline — run with --update to lock in`
    : 'style tokens: ok'
);
