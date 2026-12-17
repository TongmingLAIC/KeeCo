import { readFile, writeFile } from 'node:fs/promises';
import { catalogScopeClasses, discoveryDescription } from '../provider/catalog.ts';
const file = new URL('../keeco.yaml', import.meta.url);
const source = await readFile(file, 'utf8');
const marker = '        # MCP catalog scopes\n';
const end = '      authorizationScopes:\n';
const start = source.indexOf(marker);
const offset = source.indexOf(end);
if (offset < 0 || start > offset) throw Error('Missing Feishu connection manifest');
const prefix = source.slice(0, start < 0 ? offset : start);
const declared = new Set([...prefix.matchAll(/^ {8}([\w.:-]+):$/gm)].map(([, key]) => key));
let block = marker;
for (const scope of [...catalogScopeClasses.keys()].sort()) {
  if (declared.has(scope)) continue;
  const classes = catalogScopeClasses.get(scope);
  block += '        ' + scope + ':\n          title: ' + scope + '\n          dataClasses:\n';
  for (const value of classes) block += '            - ' + value + '\n';
}
const description = /(\n {4}feishu-mcp\.discover:\n(?: {6}[^\n]*\n)*? {6}description: )[^\n]+/;
if (!description.test(source)) throw Error('Missing Feishu discovery operation');
const updated = (prefix + block + source.slice(offset)).replace(
  description,
  (_, lead) => lead + discoveryDescription
);
if (process.argv.includes('--check')) {
  if (updated !== source) throw Error('Feishu MCP scopes need to be synchronized');
} else if (updated !== source) await writeFile(file, updated);
