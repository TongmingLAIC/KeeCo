// Current-workspace HTTP/browser acceptance. Never reads config/local.yaml.
/* global URLSearchParams */
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import { pgSessionStore, SqlSessionResourceStore } from '@keeco/session';
import { buildApp } from '../../apps/api/dist/app.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { createPresentation } = await pluginTool('office.kernel');
const { docxEngine } = await pluginTool('office.formats');

const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database, 'Independent TEST database required');
const schema = `home_overview_${randomBytes(8).toString('hex')}`;
const database = { ...loaded.database, schema };
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-identity-browser-'));
const cookieName = `test_${schema}`;
const port = 4326;
const empty = process.argv.includes('--empty');
const origin = `http://127.0.0.1:${port}`;
const pool = createPool(database, () => {});
const report = { schema, origin, checks: [], cleaned: false };
let app, closing;
const save = () =>
  writeFileSync('.local/home-overview-http.json', JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600
  });
const check = (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        report.cleaned = true;
      } finally {
        await pool.end();
        rmSync(directory, { recursive: true, force: true });
        save();
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    database,
    artifacts: { directory },
    server: { host: '127.0.0.1', port },
    identity: { mode: 'local-default', localOrigin: origin, cookieName },
    runtime: { tenantId: newEntityId() },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  const start = async () => {
    app = (await buildApp(config)).app;
    await app.listen({ host: '127.0.0.1', port });
  };
  await start();
  const boot = () =>
    fetch(`${origin}/api/v1/auth/local-default`, {
      method: 'POST',
      headers: { origin, 'x-keeco-local-bootstrap': '1', 'content-type': 'application/json' },
      body: '{}'
    });
  const first = await boot();
  assert.equal(first.status, 200);
  const cookie = first.headers
    .getSetCookie()
    .find((v) => v.startsWith(`${cookieName}=`))
    .split(';')[0];
  const accountId = (await first.json()).accountId;
  assert.ok(isEntityId(accountId));
  const me = await (await fetch(`${origin}/api/v1/me`, { headers: { cookie } })).json();
  assert.equal(me.displayName, 'default');
  assert.equal(me.accountId, accountId);
  check('automatic_default_uuid_v7_without_registration');
  let project;
  if (!empty) {
    const created = await fetch(`${origin}/api/v1/projects`, {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '本地账号验收项目', commandKey: 'identity-browser-project' })
    });
    assert.equal(created.status, 200);
    project = (await created.json()).project;
    await app.close();
    await start();
    assert.equal((await (await boot()).json()).accountId, accountId);
    assert.equal(
      (await fetch(`${origin}/api/v1/projects/${project.id}`, { headers: { cookie } })).status,
      200
    );
    check('restart_preserves_account_session_and_project');
  }
  assert.equal((await fetch(`${origin}/api/v1/me`)).status, 401);
  assert.equal(
    (
      await fetch(`${origin}/api/v1/auth/local-default`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'x-keeco-local-bootstrap': '1' }
      })
    ).status,
    403
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/auth/local-default`, {
        method: 'POST',
        headers: { origin, 'x-keeco-local-bootstrap': '1', 'x-forwarded-for': '203.0.113.1' }
      })
    ).status,
    403
  );
  check('unauthenticated_cross_origin_and_remote_forwarding_rejected');
  assert.equal((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n, 1);
  assert.equal(
    (await pool.query("SELECT count(*)::int n FROM identity_tenants WHERE kind='organization'"))
      .rows[0].n,
    0
  );
  check('one_personal_account_without_enterprise');
  if (!empty) {
    // Visual fixtures exist only in this disposable schema. All reads use real APIs.
    const actor = (
      await pool.query(
        'SELECT user_id,tenant_id FROM identity_account_memberships WHERE account_id=$1 LIMIT 1',
        [accountId]
      )
    ).rows[0];
    const store = pgSessionStore(pool),
      resources = new SqlSessionResourceStore(postgresEngine(pool, { detached: true }));
    const word = docxEngine.compose(docxEngine.create('十月的一个下午', 'blank').document, {
      kind: 'docx',
      title: '十月的一个下午',
      replaceExisting: true,
      blocks: [
        {
          type: 'paragraph',
          text: '这是一份随手写下的文档，没有特别的目的，只是想让这一页上有一些字。'
        },
        {
          type: 'paragraph',
          text: '窗外的光从西边斜进来，落在桌角，把杯子里的水照得发亮。楼下有人在慢慢走，树叶还没有落完，风把它们一层层地翻过去，像是在数数，又像只是在闲着。'
        }
      ]
    }).document;
    const slides = createPresentation('Agent OS 架构设计与进展汇报');
    const examples = [
      {
        title: '创建Word文档',
        hour: 1,
        minute: 21,
        text: '已经写好了，文件为 随手写的一页.docx（A4 版面，1 页内容，6 个段落，约 200 字）。\n标题是「十月的一个下午」，正文是几段随手写的小短文——关于某个下午窗边的光、楼下的风声，最后落款「某个普通的下午」。这份文档已保存为第 1 版，可以直接下载查看。如果你想调整文字，也可以接着修改。',
        name: '随手写的一页.docx',
        content: word,
        format: 'docx'
      },
      {
        title: 'Agent OS汇报设计',
        hour: 21,
        minute: 15,
        daysAgo: 9,
        text: 'PPT已创建完成，共13页，结构如下：\n汇报结构：1. 封面：Agent OS 架构设计与进展汇报 2. 目录：6个章节概览 3. 背景与目标：为什么需要Agent OS 4. 核心概念：Agent OS的定义与边界 5. 整体架构：分层设计（应用层、执行层、治理层） 6. 后续计划。',
        name: 'Agent OS 架构设计与进展汇报.pptx',
        content: slides,
        format: 'pptx'
      },
      { title: '未命名会话', hour: 14, minute: 21, daysAgo: 12, text: '' },
      { title: '未命名会话', hour: 13, minute: 20, daysAgo: 13, text: '' },
      { title: '未命名会话', hour: 12, minute: 19, daysAgo: 14, text: '' }
    ];
    if (process.argv.includes('--decisions'))
      examples.push({
        title: '季度研发规划与产品发布节奏',
        hour: 14,
        minute: 20,
        text: '研发重点已整理。下一步需要确定验证的优先范围。',
        question: '先验证个人使用闭环，还是先补齐团队协作？'
      });
    for (const example of examples) {
      const sessionId = newEntityId(),
        at = new Date();
      if (example.daysAgo) at.setDate(at.getDate() - example.daysAgo);
      at.setHours(example.hour, example.minute, 0, 0);
      await store.createSession({
        sessionId,
        tenantId: actor.tenant_id,
        workspaceId: config.runtime.workspaceId,
        ownerType: 'human',
        ownerId: actor.user_id,
        title: example.title,
        now: at
      });
      const addItem = async (kind, payload, throughSeq) =>
        store.foldItemEvent({ tenantId: actor.tenant_id }, sessionId, {
          itemId: newEntityId(),
          kind,
          parentItemId: null,
          audience: 'members',
          throughSeq,
          payload,
          now: at
        });
      if (example.text) await addItem('agent_message', { text: example.text }, 1);
      if (example.question)
        await addItem(
          'question',
          { question: example.question, status: 'open', blocking: 'session' },
          2
        );
      if (example.name) {
        const documentId = newEntityId(),
          content = Buffer.from(example.content),
          digest = createHash('sha256').update(content).digest('hex');
        await pool.query(
          `INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name) VALUES ($1,$2,$3,1,$4,$5,$6,$7)`,
          [
            actor.tenant_id,
            actor.user_id,
            documentId,
            content,
            digest,
            example.format,
            example.name
          ]
        );
        const resourceId = 'document:' + documentId;
        await resources.insertLink(
          { tenantId: actor.tenant_id },
          {
            sessionId,
            linkId: newEntityId(),
            relation: 'artifact_delivery',
            resourceId,
            versionRef: 'v1',
            sourceRef: 'home-visual-fixture',
            audience: 'members',
            now: at
          }
        );
        await addItem(
          'artifact_version',
          { resourceId, versionRef: 'v1', digest: 'sha256:' + digest },
          3
        );
        const description = await fetch(
          origin +
            '/api/v1/sessions/' +
            sessionId +
            '/resource-description?' +
            new URLSearchParams({ resourceId, versionRef: 'v1' }),
          { headers: { cookie } }
        );
        assert.equal(description.status, 200);
      }
    }
    check('real_session_and_resource_reads_with_isolated_visual_fixtures');
  } else {
    const response = await fetch(`${origin}/api/v1/sessions`, { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sessions.length, 0);
    check('empty_home_without_sessions_projects_or_artifacts');
  }
  report.accountId = accountId;
  report.projectId = project?.id;
  save();
  if (process.argv.includes('--browser')) {
    console.log(`BROWSER ${origin}/ (SIGINT cleans the isolated schema, attachments and server)`);
    await new Promise(() => {});
  }
} finally {
  await close();
}
