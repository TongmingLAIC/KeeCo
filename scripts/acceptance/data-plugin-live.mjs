/** Real provider, disposable application. No canned responses, source seeding or tool sequence.
 * Upload ordinary files and ask questions in the existing UI. SIGTERM cleans the data root.
 * Uses an existing credential from the environment/config; supports explicit chat protocols. */
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const configIndex = process.argv.indexOf('--model-config');
const modelEnv =
  configIndex < 0
    ? process.env
    : JSON.parse(await readFile(resolve(process.argv[configIndex + 1]), 'utf8')).env;
const modelIndex = process.argv.indexOf('--model');
if (modelIndex >= 0) {
  if (!process.argv[modelIndex + 1]) throw Error('Missing --model value');
  modelEnv.ANTHROPIC_MODEL = process.argv[modelIndex + 1];
}
for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'])
  if (!modelEnv[key]) throw Error(`Missing configured model: ${key}`);
const argument = (name, fallback) => {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  if (!process.argv[index + 1]) throw Error(`Missing ${name} value`);
  return process.argv[index + 1];
};
const protocol = argument('--protocol', 'anthropic.messages');
if (!['openai.chat', 'anthropic.messages'].includes(protocol)) throw Error('Unsupported protocol');
const upstream = argument('--base-url', modelEnv.ANTHROPIC_BASE_URL);
const thinking = argument('--thinking', null);
if (
  thinking !== null &&
  (protocol !== 'openai.chat' || !['enabled', 'disabled'].includes(thinking))
)
  throw Error('Unsupported thinking option');
const protocolCapabilities =
  thinking === null
    ? null
    : {
        'openai.chat': {
          parameterProfile: {
            revision: 'explicit-thinking-mode-v1',
            controls: [
              {
                id: 'reasoning.mode',
                label: '思考模式',
                widget: 'select',
                default: thinking,
                options: [
                  { value: 'enabled', label: '启用' },
                  { value: 'disabled', label: '关闭' }
                ],
                bindings: [
                  {
                    target: 'body',
                    path: 'thinking.type',
                    values: { enabled: 'enabled', disabled: 'disabled' }
                  }
                ]
              }
            ]
          }
        }
      };
if (new URL(upstream).origin !== new URL(modelEnv.ANTHROPIC_BASE_URL).origin)
  throw Error('Credential forwarding to another origin is not allowed');
const root = await mkdtemp(join(tmpdir(), 'keeco-data-live-'));
const origin = 'http://127.0.0.1:4348';
const evidence = resolve('.local/data-plugin-real');
await mkdir(evidence, { recursive: true });
const key = randomBytes(32);
let host, closing, relay;
const stats = {
  model: modelEnv.ANTHROPIC_MODEL,
  protocol,
  thinking,
  requests: 0,
  providerOrigin: new URL(upstream).origin
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const url = String(args[0] instanceof globalThis.Request ? args[0].url : args[0]);
  if (url.startsWith(upstream)) {
    if (++stats.requests > 60) throw Error('Real-model acceptance request budget exhausted');
    console.log(JSON.stringify({ event: 'real-provider-request', number: stats.requests }));
  }
  return originalFetch(...args);
};
async function report() {
  if (!host) return;
  const db = host.runtime.context.sqliteDatabase;
  const runs = (await db.query('SELECT id,status,output,failure FROM agent_runs')).rows;
  const calls = (
    await db.query(
      'SELECT runtime_session_id AS session_id,event FROM agent_session_events ORDER BY runtime_session_id,seq'
    )
  ).rows
    .map((r) => ({ sessionId: r.session_id, ...JSON.parse(String(r.event)) }))
    .filter((e) => ['tool/call', 'tool/result'].includes(e.type));
  let traces = [];
  try {
    traces = (await db.query('SELECT record FROM data_model_traces')).rows.map((r) =>
      JSON.parse(String(r.record))
    );
  } catch {
    /* Optional trace table can be absent. */
  }
  await writeFile(
    join(evidence, 'report.json'),
    JSON.stringify({ ...stats, runs, calls, traces }, null, 2),
    { mode: 0o600 }
  );
}
async function close() {
  return (closing ??= (async () => {
    try {
      await report();
    } finally {
      await host?.close();
      relay?.closeAllConnections();
      if (relay?.listening) await new Promise((done) => relay.close(done));
      await rm(root, { recursive: true, force: true });
      console.log(JSON.stringify({ cleaned: true, root, ...stats }));
    }
  })());
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
process.once('uncaughtException', (error) => {
  console.error(error.message);
  void close().then(() => process.exit(1));
});
process.once('unhandledRejection', (error) => {
  console.error(String(error));
  void close().then(() => process.exit(1));
});
try {
  // Transparent transport only. The existing model credential stays in memory;
  // only a disposable local relay token is stored in the isolated model catalog.
  const relayToken = randomBytes(32).toString('hex');
  relay = createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      !(
        protocol === 'openai.chat'
          ? ['/v1/chat/completions']
          : ['/v1/messages', '/v1/messages/count_tokens']
      ).includes(req.url) ||
      (protocol === 'openai.chat'
        ? req.headers.authorization !== `Bearer ${relayToken}`
        : req.headers['x-api-key'] !== relayToken)
    ) {
      res.writeHead(403).end();
      return;
    }
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 25 * 1024 * 1024) throw Error('request_too_large');
        chunks.push(chunk);
      }
      const response = await fetch(upstream.replace(/\/$/, '') + req.url, {
        method: 'POST',
        redirect: 'error',
        signal: abort.signal,
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': modelEnv.ANTHROPIC_AUTH_TOKEN,
          authorization: `Bearer ${modelEnv.ANTHROPIC_AUTH_TOKEN}`
        },
        body: Buffer.concat(chunks)
      });
      if (!response.ok) {
        const detail = (await response.clone().text())
          .replaceAll(modelEnv.ANTHROPIC_AUTH_TOKEN, '[redacted]')
          .slice(0, 2000);
        console.error(
          JSON.stringify({ event: 'provider-rejected', status: response.status, detail })
        );
      }
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') ?? 'application/json'
      });
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: abort.signal.aborted ? 'request_canceled' : 'model_transport_failed' }
        })
      );
    }
  });
  await new Promise((done) => relay.listen(0, '127.0.0.1', done));
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port: 4348 },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `data_live_${root.split('-').at(-1)}`
      },
      personal: { dataRoot: root },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'warn' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated-live-model',
        state: async () => 'available',
        current: async () => ({ keyId: 'temporary', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'data-live-model' });
  const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId(),
    tenantId = login.owner.tenantId;
  await catalog.createProvider({
    id: providerId,
    tenantId,
    providerKey: protocol === 'openai.chat' ? 'openai' : 'anthropic',
    name: '真实模型隔离验证',
    baseUrl: `http://127.0.0.1:${relay.address().port}`,
    credentialRef: new ProviderCredentialResolver(await host.secrets.box()).seal(relayToken),
    rpmLimit: 60,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await catalog.createModel({
    id: modelId,
    tenantId,
    providerId,
    ownerUserId: null,
    modelId: modelEnv.ANTHROPIC_MODEL,
    legacyModelIds: [],
    upstreamModelId: modelEnv.ANTHROPIC_MODEL,
    upstreamModelName: null,
    baseModelName: null,
    name: { zh: `真实模型 ${modelEnv.ANTHROPIC_MODEL}` },
    modelVendor: null,
    modelTypes: ['chat'],
    modelFeatures: [],
    protocolCapabilities,
    webSearchEnabled: false,
    contextLength: 128000,
    maxOutputTokens: 8192,
    modelSource: null,
    pricing: null,
    status: 'enabled'
  });
  await catalog.createManualRoute({
    tenantId,
    modelCatalogId: modelId,
    providerId,
    upstreamModelId: modelEnv.ANTHROPIC_MODEL,
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol,
    status: 'enabled'
  });
  // Write only non-secret diagnostics; do not export the provider credential or host key.
  const timer = setInterval(
    () => void report().catch((error) => console.error(error.message)),
    15000
  );
  timer.unref();
  console.log(JSON.stringify({ ready: true, origin, root, pid: process.pid, ...stats }));
} catch (error) {
  console.error(error.message);
  await close();
  process.exitCode = 1;
}
