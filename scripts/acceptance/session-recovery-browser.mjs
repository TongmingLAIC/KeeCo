// Disposable browser check with a seeded, settled conversation; no model calls.
// Uses only the dedicated test DB, temporary schema/attachments/cookie. Ctrl+C cleans up.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate } from '@keeco/storage';
import { pgSessionStore, SessionItemProjection } from '@keeco/session';
import { buildApp } from '../../apps/api/dist/app.js';
const port = 4314;
const schema = `recovery_browser_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-recovery-browser-'));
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
    secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
    logging: { level: 'silent' }
  });
  app = (await buildApp(config)).app;
  await app.listen({ host: '127.0.0.1', port });
  const email = 'checkpoint-browser@example.test',
    password = 'checkpoint-browser-acceptance-123';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password, displayName: '检查点验收' }
  });
  if (registered.statusCode >= 300)
    throw new Error(`Registration failed: ${registered.statusCode}`);
  const {
    rows: [user]
  } = await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email]);
  const store = pgSessionStore(pool);
  const sessionId = newEntityId(),
    scope = { tenantId: user.tenant_id };
  await store.createSession({
    sessionId,
    ...scope,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: user.id,
    title: '检查点恢复验收',
    now: new Date()
  });
  const messages = ['先列出报告大纲', '补充报告的第二部分'];
  for (const [index, text] of messages.entries()) {
    const inputId = newEntityId(),
      inputSeq = index + 1;
    await pool.query(
      `INSERT INTO session_inputs (id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,status)
      VALUES ($1,$2,$3,$4,'human',$5,'advance',$6::jsonb,'processed')`,
      [inputId, sessionId, user.tenant_id, inputSeq, user.id, JSON.stringify({ text })]
    );
    const eventId = newEntityId(),
      replyId = newEntityId();
    await store.appendEvents(scope, sessionId, [
      {
        eventId,
        type: 'input.accepted',
        source: { kind: 'acceptance', id: eventId, eventId },
        actor: { type: 'human', id: user.id },
        itemId: `input:${inputId}`,
        payload: { text, inputSeq },
        occurredAt: new Date()
      },
      {
        eventId: replyId,
        type: 'agent.message.committed',
        source: { kind: 'acceptance', id: replyId, eventId: replyId },
        actor: { type: 'service', id: 'acceptance' },
        itemId: replyId,
        payload: {
          text: `已完成：${text}`,
          sourceInputSeq: inputSeq,
          answeringInputSeq: inputSeq
        },
        occurredAt: new Date()
      }
    ]);
  }
  await pool.query('UPDATE sessions SET next_input_seq=$2 WHERE id=$1', [
    sessionId,
    messages.length + 1
  ]);
  await new SessionItemProjection({ store }).advance(scope, sessionId);
  console.log(
    JSON.stringify({
      ready: true,
      url: `http://127.0.0.1:${port}/session/${sessionId}`,
      email,
      password,
      schema
    })
  );
  await new Promise(() => {});
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Acceptance failed');
  await close();
  process.exitCode = 1;
}
