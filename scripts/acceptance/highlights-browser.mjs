import { SecretsBox } from '@keeco/secrets';
import { Buffer } from 'node:buffer';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { createSessionHighlightsAnalyzer } from '../../apps/api/dist/highlights-analyzer.js';
// Isolated Highlights browser fixture. Never writes the daily database.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { pgProjects, pgSessionStore } from '@keeco/session';
import { SqlHighlights, HighlightsDiscovery } from '@keeco/highlights';
import { buildApp } from '../../apps/api/dist/app.js';
const realIndex = process.argv.indexOf('--real-model');
const realModel = realIndex < 0 ? null : process.argv[realIndex + 1];
if (realIndex >= 0 && !realModel) throw Error('Exact model required');
let sourcePool,
  liveAnalyzer,
  calls = 0;
const port = 4325,
  schema = 'highlights_browser_' + randomBytes(8).toString('hex');
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-highlights-browser-'));
let pool, app, discovery, closing;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await discovery?.stop();
      await app?.close();
    } finally {
      try {
        if (pool) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pool?.end();
        if (sourcePool) {
          await sourcePool.query('ROLLBACK');
          await sourcePool.end();
        }
        rmSync(directory, { recursive: true, force: true });
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  if (realModel) {
    const source = await loadConfig('config/local.yaml');
    sourcePool = createPool({ ...source.database, maxConnections: 1 }, () => {});
    await sourcePool.query('BEGIN READ ONLY');
    const store = new SqlModelCatalogStore(postgresEngine(sourcePool, { detached: true }), {
        preferences: { owner: 'account' }
      }),
      policy = new TenantScopeModelAccessPolicy(store),
      principal = { tenantId: 'local', userId: newEntityId() };
    const binding = await resolveAuthorizedModel(
      store,
      policy,
      principal,
      realModel,
      'openai.chat'
    );
    if (
      binding.model.ownerUserId !== null ||
      binding.provider.ownerUserId !== null ||
      binding.provider.spendLimitMicros !== null
    )
      throw Error('Requires authorized uncapped shared model');
    const call = createNativeModelCall({
      store,
      policy,
      credentials: new ProviderCredentialResolver(new SecretsBox(source.secrets))
    });
    liveAnalyzer = createSessionHighlightsAnalyzer(async (input) => {
      if (++calls > 4) throw Error('Acceptance model call limit exceeded');
      const result = await call({
        ...principal,
        modelIdentifier: realModel,
        request: {
          protocol: 'openai.chat',
          operation: 'inference',
          body: {
            model: realModel,
            max_tokens: 4096,
            stream: false,
            messages: [
              { role: 'system', content: input.generate.instructions.join('\n') },
              ...input.generate.transcript
            ]
          },
          signal: globalThis.AbortSignal.timeout(60_000)
        }
      });
      let text = '';
      for await (const chunk of result.body) text += Buffer.from(chunk).toString();
      if (result.status !== 200) throw Error('Model request failed: ' + result.status);
      const parsed = JSON.parse(text);
      console.log(
        JSON.stringify({
          call: calls,
          finish: parsed.choices?.[0]?.finish_reason,
          characters: parsed.choices?.[0]?.message?.content?.length ?? 0
        })
      );
      return { content: parsed.choices?.[0]?.message?.content };
    });
  }
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw Error('Dedicated test database required');
  const database = { ...loaded.database, schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    database,
    server: { host: '127.0.0.1', port },
    artifacts: { directory },
    identity: { cookieName: 'keeco_' + schema },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  app = (await buildApp(config)).app;
  await app.highlights?.discovery?.stop();
  const email = 'highlights-browser@example.test',
    password = 'Highlights-isolated-123';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password, displayName: '重点体验验收' }
  });
  if (registered.statusCode !== 201) throw Error(registered.body);
  const user = (await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email]))
    .rows[0];
  const actor = { userId: user.id, tenantId: user.tenant_id };
  const project = await pgProjects(pool).create(actor, {
    name: '产品发布计划',
    description: '重点验收：决策、记忆、授权和引用。',
    commandKey: 'seed-project'
  });
  const store = pgSessionStore(pool),
    sessionId = newEntityId();
  await store.createSession({
    sessionId,
    tenantId: actor.tenantId,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: actor.userId,
    title: '发布范围与验证方式',
    now: new Date()
  });
  await pgProjects(pool).assign(actor, sessionId, project.id, 0);
  const texts = [
    ['user_message', '我们决定先完成个人使用闭环，再扩大到企业协作。验收必须使用独立测试数据库。'],
    ['agent_message', '形成的原则是：重点应保存形成过程和来源，系统可以发现，只有人能取消。'],
    ['user_message', '我确认这个原则。自动发现是首版核心能力，失败后应能重试。']
  ];
  const items = [];
  for (const [kind, text] of texts) {
    const id = newEntityId();
    items.push(id);
    await pool.query(
      `INSERT INTO session_items(id,session_id,tenant_id,kind,audience,through_seq,payload) VALUES($1,$2,$3,$4,'members',$5,$6)`,
      [id, sessionId, actor.tenantId, kind, items.length, JSON.stringify({ text })]
    );
  }
  const runId = newEntityId();
  await pool.query(
    `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id) VALUES($1,$2,$3,'test',$1,'digest','settled','{"modelId":"fixture-model"}','{}','{}',0,'{}','{}',now(),now(),$4)`,
    [runId, actor.tenantId, config.runtime.workspaceId, sessionId]
  );
  const highlights = new SqlHighlights(postgresEngine(pool, { detached: true }), {
    owner: 'account'
  });
  await highlights.create(actor, {
    scope: { kind: 'session', sessionId },
    type: 'quote',
    source: {
      kind: 'session_item',
      sessionId,
      itemId: items[0],
      quote: '验收必须使用独立测试数据库。'
    },
    title: '验收数据始终隔离'
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password }
  });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const memory = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${project.id}/memory`,
    headers: { cookie },
    payload: {
      commandId: 'memory-fixture',
      expectedRevision: 0,
      memory: { text: '发布顺序：个人闭环 → 企业扩展。' },
      enabled: true
    }
  });
  if (memory.statusCode !== 200) throw Error(memory.body);
  await pool.query(
    `INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,status,writer_fence,expires_at,decided_at,decided_by,reason) VALUES($1,$2,'fixture-call','read_project_files','fixture-digest','approved','fixture-fence',now()+interval '1 day',now(),$3,'仅允许读取当前项目文件')`,
    [runId, sessionId, actor.userId]
  );
  discovery = new HighlightsDiscovery(pool, highlights, {
    semanticBudget: 10,
    logger: { warn: (message, detail) => console.warn(message, detail) },
    analyzer: liveAnalyzer ?? {
      async analyze(input) {
        const last = input.messages.at(-1);
        return {
          candidates: last
            ? [
                {
                  type: last.role === 'user' ? 'decision' : 'observation',
                  title: last.role === 'user' ? '先完成个人闭环' : '重点保留来源与人的取舍',
                  excerpt: last.text,
                  reason: '发布范围讨论中明确了优先级和产品原则。',
                  itemId: last.itemId,
                  confirmation: last.role === 'user' ? 'human_confirmed' : 'proposed'
                }
              ]
            : []
        };
      }
    }
  });
  await discovery.tick();
  if (realModel) {
    const failures = (
      await pool.query(
        "SELECT stream,status,error_code FROM highlight_discovery_jobs WHERE status<>'done'"
      )
    ).rows;
    const found = (await highlights.listSession(actor, sessionId, { origin: 'system' })).highlights;
    if (
      failures.length ||
      !found.some((h) => h.type === 'decision') ||
      !found.some((h) => h.type === 'observation')
    )
      throw Error(
        'Real discovery acceptance failed: ' +
          JSON.stringify({ failures, types: found.map((h) => h.type) })
      );
    writeFileSync(
      '.local/highlights-real-model.json',
      JSON.stringify(
        {
          model: realModel,
          calls,
          passed: true,
          highlights: found.map((h) => ({
            type: h.type,
            title: h.title,
            excerpt: h.excerpt,
            confirmation: h.occurrence?.confirmation,
            evidence: h.evidence
          }))
        },
        null,
        2
      )
    );
    console.log(
      JSON.stringify({ realModel, calls, passed: true, types: found.map((h) => h.type) })
    );
    await close();
  } else {
    await app.listen({ host: '127.0.0.1', port });
    console.log(
      JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${port}/session/${sessionId}`,
        projectUrl: `http://127.0.0.1:${port}/session?project=${project.id}&tab=highlights`,
        personalUrl: `http://127.0.0.1:${port}/highlights`,
        email,
        password,
        schema,
        sessionId
      })
    );
  }
} catch (error) {
  await close();
  throw error;
}
