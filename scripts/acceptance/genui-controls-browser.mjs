import assert from 'node:assert/strict';
import { Context } from '@keeco/cordis';

// Disposable browser check for standard GenUI, forms, questions and approvals; no model calls.
// Uses only the dedicated test DB, temporary schema/attachments/cookie. Ctrl+C cleans up.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { pgSessionStore, SessionItemProjection } from '@keeco/session';
import { buildApp } from '../../apps/api/dist/app.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { createGenuiPlugin, SqlGenuiStore } = await pluginTool('interactions.genui');
const port = 4324;
const schema = `genui_browser_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-genui-browser-'));
let pool, app, closing;
const genuiContext = new Context();
await genuiContext.plugin(createGenuiPlugin());
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
      await genuiContext.fiber.dispose();
    } finally {
      if (pool) {
        try {
          await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await pool.end();
        }
      }
      rmSync(directory, { recursive: true, force: true });
      console.log(JSON.stringify({ cleaned: true, schema }));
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
  if (!process.argv.includes('--verify')) await app.listen({ host: '127.0.0.1', port });
  const email = 'genui-browser@example.test',
    password = 'genui-browser-acceptance-123';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password, displayName: 'GenUI 验收' }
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
    title: 'GenUI 控件验收',
    now: new Date()
  });
  const messages = ['查看交互卡片'];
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
        itemId: inputId,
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
  const surfaces = genuiContext.genui.bindSession({
    store,
    surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
    handlers: new Map([['session.input', async () => ({ inputRef: newEntityId() })]])
  });
  const button = (id, text, variant = 'default', extra = {}) => [
    { id: id + 'Text', component: 'Text', text },
    {
      id,
      component: 'Button',
      child: id + 'Text',
      variant,
      action: { event: { name: 'session.input', context: { text } } },
      ...extra
    }
  ];
  const components = [
    {
      id: 'root',
      component: 'Column',
      children: ['heading', 'buttons', 'choices', 'tabs', 'modal']
    },
    { id: 'heading', component: 'Text', text: '计划与建议', variant: 'h3' },
    {
      id: 'buttons',
      component: 'Row',
      children: ['primary', 'secondary', 'borderless', 'disabled']
    },
    ...button('primary', '采用建议', 'primary'),
    ...button('secondary', '查看说明'),
    ...button('borderless', '稍后处理', 'borderless'),
    ...button('disabled', '暂不可用', 'primary', {
      checks: [
        {
          condition: { call: 'regex', args: { value: '', pattern: '\\S' }, returnType: 'boolean' },
          message: '请先补充内容'
        }
      ]
    }),
    {
      id: 'choices',
      component: 'ChoicePicker',
      label: '关注方向',
      displayStyle: 'chips',
      variant: 'multipleSelection',
      value: { path: '/choices' },
      options: [
        { label: '产品设计', value: 'product' },
        { label: '技术开发', value: 'engineering' },
        { label: '需要更多时间深入了解的长期工作方向', value: 'long' }
      ]
    },
    {
      id: 'tabs',
      component: 'Tabs',
      tabs: [
        { title: '本周', child: 'week' },
        { title: '后续安排', child: 'later' }
      ]
    },
    { id: 'week', component: 'Text', text: '先明确本周要完成的目标。' },
    { id: 'later', component: 'Card', child: 'laterAction' },
    ...button('laterAction', '继续规划', 'primary'),
    { id: 'modal', component: 'Modal', trigger: 'open', content: 'modalContent' },
    ...button('open', '展开详情', 'borderless'),
    { id: 'modalContent', component: 'Column', children: ['detail', 'modalAction'] },
    { id: 'detail', component: 'Text', text: '这里展示计划的补充说明。' },
    ...button('modalAction', '使用这个方案', 'primary')
  ];
  const jsonl = [
    {
      version: 'v0.9',
      createSurface: {
        surfaceId: 'controls',
        catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json'
      }
    },
    { version: 'v0.9', updateComponents: { surfaceId: 'controls', components } },
    {
      version: 'v0.9',
      updateDataModel: { surfaceId: 'controls', path: '/', value: { choices: ['product'] } }
    }
  ]
    .map((m) => JSON.stringify(m))
    .join('\n');
  for (const components of [
    [{ component: 'a2ui', jsonl }],
    [
      { component: 'text', text: '报告与表单' },
      {
        component: 'form',
        fields: [
          {
            key: 'title',
            label: '报告标题',
            input: 'text',
            required: true,
            placeholder: '填写报告标题'
          },
          {
            key: 'details',
            label: '补充说明',
            input: 'textarea',
            help: '支持多行，填写背景和具体要求'
          },
          {
            key: 'audience',
            label: '阅读对象',
            input: 'select',
            options: ['自己', '团队'],
            required: true
          },
          {
            key: 'sections',
            label: '包含内容',
            input: 'multiselect',
            options: ['进展', '风险', '计划']
          }
        ]
      }
    ]
  ]) {
    const result = await surfaces.publish(scope, { type: 'human', id: user.id }, sessionId, {
      rendererKey: 'report.v1',
      components,
      actions: [{ actionKey: 'session.input', label: '继续整理', ttlMs: 3600000 }]
    });
    if (result.outcome !== 'published') throw Error(JSON.stringify(result));
  }
  for (const [kind, payload] of [
    [
      'question',
      {
        question: '先从哪个方向开始？',
        options: ['产品设计', '技术开发'],
        status: 'open',
        answered: false,
        sourceInputSeq: 1
      }
    ],
    [
      'call',
      {
        tool: 'file.write',
        runId: newEntityId(),
        callId: newEntityId(),
        status: 'waiting',
        input: { path: '计划.md' },
        approval: { status: 'pending', requestDigest: 'a'.repeat(64), mode: 'on_demand' },
        sourceInputSeq: 1
      }
    ]
  ])
    await pool.query(
      "INSERT INTO session_items(id,session_id,tenant_id,kind,audience,through_seq,payload) VALUES($1,$2,$3,$4,'members',1,$5)",
      [newEntityId(), sessionId, user.tenant_id, kind, payload]
    );
  await new SessionItemProjection({ store }).advance(scope, sessionId);
  const baidu = await surfaces.publish(
    scope,
    { type: 'human', id: user.id },
    sessionId,
    genuiContext.genui.prepare({
      protocol: 'baidu.search',
      version: '1.0.0',
      data: { query: '生成式 UI' }
    })
  );
  if (baidu.outcome !== 'published') throw new Error('Baidu card publication failed');
  await new SessionItemProjection({ store }).advance(scope, sessionId);
  if (process.argv.includes('--verify')) {
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password }
    });
    assert.equal(login.statusCode, 200);
    const cookies = login.headers['set-cookie'];
    const cookie = (Array.isArray(cookies) ? cookies : [cookies])
      .filter(Boolean)
      .map((value) => value.split(';')[0])
      .join('; ');
    const headers = { cookie };
    assert.equal((await app.inject('/api/v1/genui/protocols')).statusCode, 401);
    const catalog = await app.inject({ url: '/api/v1/genui/protocols', headers });
    assert.equal(catalog.statusCode, 200);
    assert.deepEqual(
      catalog.json().items.map((item) => item.protocol),
      ['baidu.search', 'a2ui', 'user.prompt', 'permission.request']
    );
    const published = await app.inject({
      method: 'POST',
      url: '/api/v1/genui/sessions/' + sessionId + '/surfaces',
      headers,
      payload: { protocol: 'baidu.search', version: '1.0.0', data: { query: '中文 & a=b' } }
    });
    assert.equal(published.statusCode, 201, published.body);
    const card = published.json().surface;
    assert.match(
      card.surfaceId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    assert.equal(
      (
        await new SqlGenuiStore(postgresEngine(pool, { detached: true })).getSurface(
          scope,
          card.surfaceId
        )
      ).components[0].query,
      '中文 & a=b'
    );
    for (const prefix of ['/api/v1/genui/surfaces/', '/api/v1/surfaces/']) {
      const read = await app.inject({ url: prefix + card.surfaceId, headers });
      assert.equal(read.statusCode, 200, read.body);
      assert.equal(read.json().surface.rendererKey, 'genui:baidu.search@1.0.0');
    }
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/genui/sessions/' + sessionId + '/surfaces',
      headers,
      payload: {
        protocol: 'baidu.search',
        version: '1.0.0',
        data: { query: 'hello', url: 'https://example.invalid' }
      }
    });
    assert.equal(invalid.statusCode, 400);
    const permission = await app.inject({
      method: 'POST',
      url: '/api/v1/genui/sessions/' + sessionId + '/surfaces',
      headers,
      payload: { protocol: 'permission.request', version: '1.0.0', data: {} }
    });
    assert.equal(permission.statusCode, 400);
    console.log(
      JSON.stringify({
        verified: true,
        protocols: 4,
        persisted: true,
        authenticated: true,
        legacyRead: true,
        invalidParametersRejected: true,
        syntheticPermissionsRejected: true
      })
    );
    await close();
  } else {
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
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Acceptance failed');
  await close();
  process.exitCode = 1;
}
