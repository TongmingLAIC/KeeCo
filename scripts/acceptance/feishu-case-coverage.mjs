import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseAllDocuments } from 'yaml';
import { mobileFeishuGroup } from '../../packages/contracts/src/mobile-feishu.ts';
import { mobileInboxReads } from '../../packages/plugins/src/modules/feishu/mobile-inbox.ts';
import { mobileOfficeReads } from '../../packages/plugins/src/modules/feishu/mobile-office.ts';
import { inboxQueries } from '../../tests/helpers/mobile-feishu-inbox-queries.ts';
import { officeQueries } from '../../tests/helpers/mobile-feishu-office-queries.ts';
import { apply as registerDsh } from '../../packages/plugins/src/modules/feishu/dsh/index.js';
import {
  catalogByName,
  catalogRoutes
} from '../../packages/plugins/src/modules/feishu/provider/catalog.ts';
import { feishuMcpTools } from '../../packages/plugins/src/modules/feishu/provider/mcp-tools.ts';

const source = (path) => readFile(new URL('../../' + path, import.meta.url), 'utf8');
const [plugin, ...skills] = parseAllDocuments(
  await source('packages/plugins/src/modules/feishu/keeco.yaml')
).map((doc) => doc.toJS());
const reads = [...mobileInboxReads, ...mobileOfficeReads];
const queries = [...inboxQueries, ...officeQueries];
const groups = new Set(mobileFeishuGroup.options);
assert.deepEqual(new Set(reads.map((tool) => tool.group)), groups);
assert.deepEqual(new Set(queries.map((sample) => sample.group)), groups);
assert.equal(new Set(reads.map((tool) => tool.id)).size, reads.length);
for (const tool of reads) {
  assert(tool.scopes.length > 0, tool.id);
  for (const scope of tool.scopes) {
    const declaration = plugin.spec.connections.feishu.scopes[scope];
    assert(declaration?.dataClasses.includes('personal-read'), tool.id + ' ' + scope);
    assert(!declaration.dataClasses.some((kind) => kind.endsWith('-write')), tool.id + ' ' + scope);
  }
}
for (const sample of queries) {
  const tool = reads.find((entry) => entry.id === sample.tool);
  assert.equal(tool?.group, sample.group, sample.tool);
  assert(tool.schema.safeParse(sample.args).success, sample.tool);
  assert(JSON.stringify(sample.data).includes('FS_MARKER'), sample.tool);
}

const operations = new Set(Object.keys(plugin.spec.operations));
const expected = new Map();
function register(group, name, title, risk) {
  assert(!expected.has(name), 'Duplicate entry ' + name);
  expected.set(name, { group, title, risk });
}

for (const tool of feishuMcpTools) {
  assert(operations.delete('feishu-mcp.' + tool.id), 'Missing fixed operation ' + tool.id);
  register(
    'T',
    tool.name,
    tool.title,
    tool.name === 'im.v1.message.create' ? '高风险写入' : tool.write ? '写入' : '只读'
  );
}
for (const tool of catalogByName.values()) {
  assert(
    operations.has('feishu-mcp.' + catalogRoutes[tool.risk]),
    'Missing catalog route for ' + tool.name
  );
  register(
    'T',
    tool.name,
    tool.title,
    { read: '只读', write: '写入', 'high-risk-write': '高风险写入' }[tool.risk]
  );
}
for (const name of operations) register('O', name, plugin.spec.operations[name].title);
for (const name of plugin.spec.contains.skills) {
  assert(
    skills.some((skill) => skill.metadata.name === name),
    'Missing skill ' + name
  );
  register('F', name);
}
registerDsh({ tools: { register: ({ name }) => register('F', name) } });

const seen = new Set();
for (const file of ['acceptance', 'mobile-cases', 'enterprise-cases', 'tool-cases']) {
  const rows = (await source('docs/integration/feishu-' + file + '.md')).split('\n');
  for (const row of rows) {
    if (!row.startsWith('| FS-')) continue;
    const cells = row
      .split('|')
      .slice(1, -1)
      .map((field) => field.trim());
    const [id, priority, type, title, key] = cells;
    if (priority.endsWith('/ 待填')) continue;
    assert.match(id, /^FS-[A-Z]\d{2,3}$/);
    assert.match(priority, /^P[0-2]$/);
    assert(!seen.has(id), 'Duplicate case ' + id);
    seen.add(id);
    const tool = file === 'tool-cases';
    const length = tool ? 7 : file === 'acceptance' && !id.startsWith('FS-R') ? 4 : 6;
    assert(cells.length === length && cells.every(Boolean), 'Incomplete case ' + id);
    if (!tool) continue;
    const name = key.replace(/^`|`$/g, '');
    const entry = expected.get(name);
    assert(entry, 'Unknown or duplicate target ' + name);
    assert.equal(id[3], entry.group, id);
    if (entry.title) assert.equal(title, entry.title, id);
    if (entry.risk) assert.equal(type, entry.risk, id);
    expected.delete(name);
  }
}
assert.deepEqual(Array.from(expected.keys()), [], 'Missing Feishu cases');
console.log(
  'Feishu cases:',
  seen.size,
  'MCP:',
  feishuMcpTools.length + catalogByName.size,
  'manifest operations:',
  Object.keys(plugin.spec.operations).length,
  'optional mobile reads:',
  reads.length,
  'mobile query groups:',
  groups.size
);
