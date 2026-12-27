import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configSchema } from '@keeco/config';
import {
  bundleEntryCatalog,
  moduleCatalog
} from '../../packages/plugins/dist/composition/catalog-metadata.js';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { pluginTool } from '../lib/plugin-tools.mjs';

// These queries use the declarations mounted by a fresh local host. No model,
// personal database, credentials or frozen copy of the tool catalog is involved.
export async function inspectCapabilitySearchCatalog() {
  const { searchToolCatalog } = await pluginTool('tools.search');
  const root = await mkdtemp(join(tmpdir(), 'keeco-capability-catalog-'));
  const port = await allocateLoopbackPort();
  const key = randomBytes(32);
  let host;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        server: { port },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1:' + port,
          cookieName: 'catalog_' + port
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: root,
        hostKey: {
          id: 'catalog',
          state: async () => 'available',
          current: async () => ({ keyId: 'catalog', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const definitions = host.runtime.harness.activeGeneration
      .internalContext()
      .get('tools')
      .definitions();
    const tools = definitions.map(({ name, description, parameters }) => ({
      id: name,
      description,
      inputSchema: parameters
    }));
    const bytes = new Map(
      definitions.map(({ name, description, parameters }) => [
        name,
        Buffer.byteLength(JSON.stringify({ name, description, parameters }))
      ])
    );
    const queries = [
      ['获取可用的幻灯片主题清单', ['office.listthemes']],
      ['有哪些演示文稿内容模板', ['office.listtemplates']],
      ['将报告输出成 Word 文件', ['office.export']],
      ['查阅已经创建的文档', ['office.inspect']],
      ['Click a button in a web form', ['browser.act']],
      ['访问指定网址', ['browser.open']],
      ['read source file', ['workspace.files.read']],
      ['search project code', ['workspace.files.search']],
      ['edit project file', ['workspace.files.edit']],
      ['list directory contents', ['workspace.files.list']],
      ['设置每天早上的自动提醒', ['automation.create']],
      ['为待办事项设置提醒', ['items.remind']],
      // Device-only operations are not mounted by the desktop host; keep the
      // query visible without scoring it against the desktop hit rate.
      ['read my notifications', ['notifications.read'], 'device-only']
    ];
    const results = queries.map(([query, expected, surface = 'host']) => {
      const found = searchToolCatalog(tools, { query });
      return {
        query,
        expected,
        surface,
        loaded: found.loadedTools,
        hit: expected.every((id) => found.loadedTools.includes(id)),
        deterministic:
          JSON.stringify(found) === JSON.stringify(searchToolCatalog(tools, { query })),
        bytes: found.loadedTools.reduce((sum, id) => sum + bytes.get(id), 0)
      };
    });
    const scored = results.filter((result) => result.surface === 'host');
    const declarations = tools.flatMap((tool) => {
      const issues = [
        ...(!/\p{Script=Han}/u.test(tool.description ?? '') ? ['missingChinesePurpose'] : []),
        ...(!/[A-Za-z]{3}/.test(tool.description ?? '') ? ['missingEnglishPurpose'] : []),
        ...(bytes.get(tool.id) > 8192 ? ['definitionOver8KiB'] : [])
      ];
      return issues.length ? [{ id: tool.id, bytes: bytes.get(tool.id), issues }] : [];
    });
    const productsWithoutTags = [...new Map([...bundleEntryCatalog, ...moduleCatalog])]
      .filter(([, copy]) => !copy.tags.some((tag) => tag.trim()))
      .map(([id]) => id);
    return {
      operations: tools.length,
      hits: scored.filter((result) => result.hit).length,
      queries: scored.length,
      meanLoadedBytes: scored.reduce((sum, result) => sum + result.bytes, 0) / scored.length,
      results,
      declarationReport: { operations: declarations, productsWithoutTags }
    };
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await inspectCapabilitySearchCatalog();
  if (process.argv[2]) {
    await mkdir(dirname(resolve(process.argv[2])), { recursive: true });
    await writeFile(process.argv[2], JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  console.log(JSON.stringify(report, null, 2));
}
