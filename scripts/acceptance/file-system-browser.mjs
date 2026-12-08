import { Buffer } from 'node:buffer';
// Dedicated test DB, ephemeral schema/files/cookie; never write acceptance data to local.yaml.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { buildApp } from '../../apps/api/dist/app.js';
import { SqlFileCatalog } from '@keeco/files';
import { SqlDocumentStore } from '@keeco/document';
const port = 4319;
const schema = `files_browser_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-files-browser-'));
let pool, app, closing;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
    } finally {
      if (pool) {
        try {
          await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await pool.end();
        }
      }
      rmSync(directory, { recursive: true, force: true });
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  const loaded = await loadConfig(resolve('.local/test-database.yaml'));
  if (!loaded.database) throw new Error('Dedicated test database required');
  pool = createPool({ ...loaded.database, schema }, () => {});
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    ...loaded,
    database: { ...loaded.database, schema },
    server: { host: '127.0.0.1', port },
    identity: { ...loaded.identity, cookieName: `keeco_${schema}` },
    artifacts: { directory },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  app = (await buildApp(config)).app;
  await app.listen({ host: '127.0.0.1', port });
  const email = 'files-browser@example.test',
    password = 'files-browser-acceptance-123';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password, displayName: '文件系统验收' }
  });
  if (registered.statusCode >= 300)
    throw new Error(`Registration failed: ${registered.statusCode}`);
  const {
    rows: [user]
  } = await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email]);
  const actor = { tenantId: user.tenant_id, userId: user.id };
  const meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool));
  const host = new DocumentHostAttachments(
    new ArtifactService(meta, new FsBlobStore(directory)),
    meta
  );
  for (const [name, mediaType, content] of [
    [
      'preview.svg',
      'image/svg+xml',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 480"><rect width="800" height="480" rx="24" fill="#f2ebff"/><circle cx="220" cy="230" r="100" fill="#7954d9"/><text x="380" y="240" font-size="38" fill="#302549">KeeCo SVG</text></svg>'
    ],
    [
      'dashboard.html',
      'text/html',
      '<main style="font:24px sans-serif;padding:40px"><h1>File preview</h1><button onclick="this.textContent=\'Interactive preview works\'">Run</button></main>'
    ],
    [
      'notes.md',
      'text/markdown',
      '# 可视化预览\n\n这是 **Markdown** 文件。\n\n| 项目 | 状态 |\n| --- | --- |\n| SVG | 已支持 |'
    ],
    ['table.csv', 'text/csv', 'name,value\nApples,12\nOranges,8'],
    ['archive.zip', 'application/zip', 'unsupported preview']
  ])
    await host.publish(actor, {
      id: newEntityId(),
      name,
      mediaType,
      content: Buffer.from(content)
    });
  const catalog = new SqlFileCatalog(
    postgresEngine(pool),
    new SqlDocumentStore(postgresEngine(pool)),
    {
      attachmentIds: 'publication',
      directoryIndex: false
    }
  );
  const folder = await catalog.operate(actor, {
    action: 'create-folder',
    parentId: null,
    name: '项目资料'
  });
  await catalog.operate(actor, { action: 'create-file', parentId: folder.id, name: '任务笔记.md' });
  console.log(
    JSON.stringify({
      ready: true,
      url: `http://127.0.0.1:${port}/files`,
      email,
      password,
      schema,
      directory
    })
  );
  await new Promise(() => {});
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Acceptance failed');
  await close();
  process.exitCode = 1;
}
