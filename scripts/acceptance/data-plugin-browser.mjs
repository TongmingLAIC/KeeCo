/** Real application UI against disposable personal-local data and a deterministic model protocol fixture.
 * Build the current workspace first. No daily database, provider credentials or cloud resources are read.
 * Stop with SIGINT/SIGTERM to remove the temporary SQLite and attachment root. */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { DocxFormatEngine } = await pluginTool('office.word');

const root = await mkdtemp(join(tmpdir(), 'keeco-data-browser-'));
const origin = 'http://127.0.0.1:4348';
const cookieName = `isolated_data_browser_${root.split('-').at(-1)}`;
const key = randomBytes(32);
let runtime, provider, closing;
async function close() {
  return (closing ??= (async () => {
    try {
      if (runtime) {
        const db = runtime.runtime.context.sqliteDatabase;
        const counts = {};
        for (const table of ['data_heads', 'data_model_traces', 'agent_runs']) {
          try {
            counts[table] = (await db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n;
          } catch {
            counts[table] = 0;
          }
        }
        console.log(JSON.stringify({ counts, modelProvider: 'isolated-deterministic-http' }));
        await runtime.close();
      }
    } finally {
      provider?.closeAllConnections();
      if (provider?.listening) await new Promise((resolve) => provider.close(resolve));
      await rm(root, { recursive: true, force: true });
      console.log(JSON.stringify({ cleaned: true, root }));
    }
  })());
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
for (const event of ['uncaughtException', 'unhandledRejection'])
  process.once(event, (error) => {
    console.error(error);
    void close().finally(() => process.exit(1));
  });
try {
  provider = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const json = (value) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(value));
        };
        if (req.url.endsWith('/embeddings'))
          return json({
            model: 'embedding',
            data: [{ index: 0, embedding: [1, 0] }],
            usage: { prompt_tokens: 4, total_tokens: 4 }
          });
        if (!body.stream) {
          const rows = JSON.parse(body.messages[1].content).catalog;
          const plan = {
            documentId: rows.find((r) => r.kind === 'document').id,
            graphId: rows.find((r) => r.kind === 'graph').id,
            leftTableId: rows.find((r) => r.columns?.includes('project')).id,
            rightTableId: rows.find((r) => r.columns?.includes('amount')).id,
            condition: { quote: 'status=accepted', relation: 'status', object: 'accepted' },
            entityColumn: 'project',
            leftKey: 'invoice',
            rightKey: 'invoice',
            amountColumn: 'amount',
            currencyColumn: 'currency'
          };
          return json({
            choices: [{ message: { content: JSON.stringify(plan) } }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
          });
        }
        const latestUser = body.messages.findLastIndex((m) => m.role === 'user');
        const current = body.messages.slice(latestUser + 1);
        const results = current.filter((m) => m.role === 'tool');
        // The protocol fixture verifies upload-to-ingest wiring, not model reasoning.
        // No document UUID, surface or generation is supplied by this fixture.
        const sequence = [{ name: 'data.ingest', args: {} }];
        const call = sequence[results.length];
        console.log(
          JSON.stringify({
            event: 'model-turn',
            available: (body.tools ?? [])
              .map((t) => t.function.name)
              .filter((n) => n.startsWith('data_')),
            next: call?.name ?? 'answer',
            toolResults: results.length
          })
        );
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const event = (delta, finish_reason) =>
          res.write(
            `data: ${JSON.stringify({ id: 'chatcmpl-data-browser', object: 'chat.completion.chunk', created: 1, model: 'chat', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
          );
        if (call) {
          event(
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `data-browser-${results.length}`,
                  type: 'function',
                  function: {
                    name: call.name.replaceAll('.', '_'),
                    arguments: JSON.stringify(call.args)
                  }
                }
              ]
            },
            null
          );
          event({}, 'tool_calls');
        } else {
          const last = results.at(-1)?.content ?? 'missing tool result';
          console.log(JSON.stringify({ event: 'actual-tool-result', result: last }));
          let summary = last;
          try {
            const receipt = JSON.parse(last);
            if (receipt.status === 'ready')
              summary = receipt.files
                .map((f) => `已接入：${f.name}（${f.surface}），原文件保持不变。`)
                .join('\n');
          } catch {
            /* Preserve the actual failure for inspection. */
          }
          event(
            {
              role: 'assistant',
              content: `隔离调试（本地协议替身，只验证附件接入）：\n\n${summary}`
            },
            null
          );
          event({}, 'stop');
        }
        res.end('data: [DONE]\n\n');
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(error) }));
      }
    });
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  runtime = await startPersonalLocal(
    configSchema.parse({
      server: { port: 4348 },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      personal: { dataRoot: root },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-data-browser-vault',
        state: async () => 'available',
        current: async () => ({ keyId: 'fixture', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await runtime.accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'isolated-data-browser'
  });
  const tenantId = login.tenantId;
  const store = runtime.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId();
  await store.createProvider({
    id: providerId,
    tenantId,
    providerKey: 'data-browser-fixture',
    name: '数据插件隔离调试',
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    credentialRef: new ProviderCredentialResolver(await runtime.secrets.box()).seal(
      'isolated-fixture'
    ),
    rpmLimit: 100,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  for (const type of ['chat', 'embedding']) {
    const id = newEntityId();
    await store.createModel({
      id,
      tenantId,
      providerId,
      ownerUserId: null,
      modelId: type,
      legacyModelIds: [],
      upstreamModelId: type,
      upstreamModelName: null,
      baseModelName: null,
      name: { zh: type === 'chat' ? '数据插件隔离调试（协议替身）' : '隔离 embedding' },
      modelVendor: null,
      modelTypes: [type],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: null,
      maxOutputTokens: null,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    await store.createManualRoute({
      tenantId,
      modelCatalogId: id,
      providerId,
      upstreamModelId: type,
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: type === 'chat' ? 'openai.chat' : 'openai.embeddings',
      status: 'enabled'
    });
  }
  const uploadFile = join(root, '项目交付说明.docx');
  await writeFile(
    uploadFile,
    new DocxFormatEngine().create('项目交付说明：第一阶段完成文件上传与自动接入。', '').document
  );
  console.log(
    JSON.stringify({
      ready: true,
      url: origin,
      root,
      pid: process.pid,
      uploadFile,
      cleanup: 'SIGINT/SIGTERM',
      modelProvider: 'isolated-deterministic-http'
    })
  );
} catch (error) {
  console.error(error);
  await close();
  process.exitCode = 1;
}
