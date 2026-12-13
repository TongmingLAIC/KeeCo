/** Opt-in live diagnosis. Source catalog is read-only; no shared fixtures or settings writes. */
import { randomBytes } from 'node:crypto';
import { Buffer, Blob } from 'node:buffer';
import { setTimeout, clearTimeout } from 'node:timers';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import WebSocket from 'ws';
import { createCanvas } from '@napi-rs/canvas';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SecretsBox } from '@keeco/secrets';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { registerGatewayRoutes } from '../../apps/api/dist/gateway.js';
const { AbortController, AbortSignal, FormData, fetch } = globalThis;

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};
if (!args.includes('--execute')) {
  console.log(
    'Live, billable synthetic calls: --execute --config config/local.yaml --tenant local --models model-a,model-b --report /absolute/report.json [--only-upstream] [--websocket-inference] [--codex-wire] [--files] [--file-reference-format deepseek-chat]'
  );
  process.exit(0);
}
const models = String(option('--models', '')).split(',').filter(Boolean);
if (!models.length || models.length > 4) throw Error('Select 1–4 exact catalog model identifiers');
const fileReferenceFormat = option('--file-reference-format', 'none');
if (!['none', 'deepseek-chat'].includes(fileReferenceFormat))
  throw Error('Select none or deepseek-chat as the file reference format');
if (fileReferenceFormat !== 'none' && !args.includes('--files'))
  throw Error('File reference inference requires --files');
const reportPath = resolve(option('--report', '.local/model-provider-capabilities.json'));
const config = await loadConfig(option('--config', 'config/local.yaml'));
if (!config.database || !config.secrets)
  throw Error('Catalog database and credential resolver required');
const pool = createPool({ ...config.database, maxConnections: 1 }, () => {});
const stop = new AbortController();
const interrupt = () => stop.abort(new Error('diagnostic_interrupted'));
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
const report = {
  checkedAt: new Date().toISOString(),
  databaseWrites: false,
  inference: [],
  upstream: [],
  websocketWire: args.includes('--codex-wire') ? 'codex-stream-field' : 'open-responses',
  ocr: {}
};
const app = Fastify({ logger: false });
const principal = { tenantId: option('--tenant', 'local'), userId: newEntityId() };
const token = randomBytes(32).toString('hex');
const store = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
  preferences: { owner: 'account' }
});
const credentials = new ProviderCredentialResolver(new SecretsBox(config.secrets));
const policy = new TenantScopeModelAccessPolicy(store);
const receipts = [];
const nativeCall = createNativeModelCall({
  store,
  credentials,
  policy,
  onStart: async () => ({
    settle: async (receipt) => {
      receipts.push(receipt);
    }
  })
});
// Authentication fixtures and all receipts live only in this process; no cookie or disk attachments.
registerGatewayRoutes(app, {
  keys: {
    verify: async (value) => {
      if (value !== token) throw Error('unauthorized');
      return principal;
    }
  },
  modelCall: null,
  nativeCall: (input) =>
    nativeCall({
      ...input,
      request: {
        ...input.request,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(45_000)])
      }
    }),
  listAuthorizedModels: async () => []
});
function safeError(error) {
  return typeof error?.code === 'string' && /^[a-zA-Z0-9_]+$/.test(error.code)
    ? error.code
    : (error?.name ?? 'Error');
}
function imageFixture() {
  const canvas = createCanvas(128, 128);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#00b050';
  ctx.fillRect(0, 0, 128, 128);
  return canvas.toBuffer('image/png').toString('base64');
}
function inferenceBody(protocol, model, image) {
  const text = 'Name the main color of this image in one English word. Do not explain.';
  if (protocol === 'anthropic.messages')
    return {
      url: '/api/gateway/anthropic/v1/messages',
      body: {
        model,
        max_tokens: 128,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }
            ]
          }
        ]
      }
    };
  if (protocol === 'openai.responses')
    return {
      url: '/api/gateway/v1/responses',
      body: {
        model,
        store: false,
        stream: true,
        max_output_tokens: 256,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text },
              { type: 'input_image', image_url: `data:image/png;base64,${image}` }
            ]
          }
        ]
      }
    };
  if (protocol === 'openai.chat')
    return {
      url: '/api/gateway/v1/chat/completions',
      body: {
        model,
        max_tokens: 128,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }
            ]
          }
        ]
      }
    };
  throw Error('Select a configured Chat, Responses or Anthropic route');
}
async function socketProbe(baseUrl, key, model) {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/responses`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((done) => {
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${key}`, 'OpenAI-Beta': 'responses_websockets=2026-02-06' },
      handshakeTimeout: 10_000,
      maxPayload: 1024 * 1024,
      followRedirects: false,
      perMessageDeflate: false
    });
    let settled = false;
    let opened = false;
    let handshakeTimer;
    let text = '';
    const rounds = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(handshakeTimer);
      stop.signal.removeEventListener('abort', aborted);
      ws.terminate();
      done({ ...result, upgraded: opened });
    };
    const timer = setTimeout(
      () => finish({ outcome: 'timeout', rounds }),
      args.includes('--websocket-inference') ? 45_000 : 11_000
    );
    const aborted = () => finish({ outcome: 'cancelled' });
    stop.signal.addEventListener('abort', aborted, { once: true });
    ws.on('open', () => {
      opened = true;
      if (!args.includes('--websocket-inference')) {
        // Like Codex's probe, allow an immediate policy/protocol close to arrive after HTTP 101.
        handshakeTimer = setTimeout(
          () => finish({ outcome: 'upgraded', status: 101, inferenceVerified: false }),
          300
        );
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'response.create',
          model,
          ...(args.includes('--codex-wire') ? { stream: true } : {}),
          store: false,
          max_output_tokens: 256,
          input: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_text',
                  text: 'Name the main color of this image in one English word.'
                },
                { type: 'input_image', image_url: `data:image/png;base64,${imageFixture()}` }
              ]
            }
          ]
        })
      );
    });
    ws.on('message', (raw) => {
      let event;
      try {
        event = JSON.parse(String(raw));
      } catch {
        finish({ outcome: 'invalid-frame' });
        return;
      }
      if (event.type === 'response.output_text.delta') text += event.delta ?? '';
      if (
        ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(
          event.type
        )
      ) {
        finish({
          outcome: 'terminal-error',
          event: event.type,
          rounds,
          error: safeError(event.error ?? event.response?.error)
        });
        return;
      }
      if (event.type !== 'response.completed') return;
      rounds.push({
        recognizedGreen: /\bgreen\b/i.test(text),
        usage: event.response?.usage ?? null
      });
      if (rounds.length === 2) {
        finish({
          outcome: 'completed',
          status: 101,
          inferenceVerified: true,
          continuationVerified: rounds.every((r) => r.recognizedGreen),
          rounds
        });
        return;
      }
      if (typeof event.response?.id !== 'string') {
        finish({ outcome: 'missing-response-id', rounds });
        return;
      }
      text = '';
      ws.send(
        JSON.stringify({
          type: 'response.create',
          model,
          ...(args.includes('--codex-wire') ? { stream: true } : {}),
          store: false,
          max_output_tokens: 256,
          previous_response_id: event.response.id,
          input: [{ role: 'user', content: 'Repeat the color you just saw, in one English word.' }]
        })
      );
    });
    ws.on('close', (code, reason) =>
      finish({
        outcome: 'closed-before-complete',
        code,
        reasonKinds: [
          'auth',
          'model',
          'unsupported',
          'invalid',
          'timeout',
          'rsv',
          'deflate',
          'mask',
          'protocol',
          'frame',
          'opcode',
          'payload',
          'stream'
        ].filter((kind) => String(reason).toLowerCase().includes(kind)),
        rounds
      })
    );
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      finish({ outcome: 'http-refused', status: res.statusCode });
    });
    ws.on('error', (error) => finish({ outcome: 'connection-error', error: safeError(error) }));
  });
}
async function fileProbe(baseUrl, key, reference) {
  const url = `${baseUrl.replace(/\/+$/, '')}/files`;
  const headers = { Authorization: `Bearer ${key}` };
  const signal = () => AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]);
  // Never enumerate or record another user's file names/content.
  const listed = await fetch(`${url}?limit=1`, { headers, signal: signal(), redirect: 'error' });
  const listingStatus = listed.status;
  await listed.body?.cancel();
  if (!listed.ok) return { listingStatus, uploadTested: false, lifecycleVerified: false };
  let id;
  const result = { listingStatus, uploadTested: true, lifecycleVerified: false };
  try {
    const body = new FormData();
    body.append('purpose', 'user_data');
    body.append('expires_after[anchor]', 'created_at');
    body.append('expires_after[seconds]', '3600');
    body.append(
      'file',
      new Blob([Buffer.from(imageFixture(), 'base64')], { type: 'image/png' }),
      'keeco-synthetic.png'
    );
    const uploaded = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: signal(),
      redirect: 'error'
    });
    result.uploadStatus = uploaded.status;
    if (!uploaded.ok) {
      await uploaded.body?.cancel();
      return result;
    }
    const value = await uploaded.json();
    if (typeof value.id !== 'string' || !/^[\w-]{1,160}$/.test(value.id))
      throw Error('invalid_file_id');
    id = value.id;
    result.expiryReported = Number.isFinite(value.expires_at);
    const retrieved = await fetch(`${url}/${encodeURIComponent(id)}`, {
      headers,
      signal: signal(),
      redirect: 'error'
    });
    result.retrieveStatus = retrieved.status;
    await retrieved.body?.cancel();
    if (reference) result.reference = await reference(id);
  } catch (error) {
    result.error = safeError(error);
  } finally {
    if (id) {
      // Cleanup has its own deadline even if the user cancelled inference.
      const deleted = await fetch(`${url}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(15_000),
        redirect: 'error'
      }).catch(() => null);
      result.deleteStatus = deleted?.status ?? null;
      const deletion = await deleted?.json().catch(() => null);
      result.deleteAcknowledged = deletion?.deleted === true || deletion?.type === 'file_deleted';
      if (!deleted?.ok || !result.deleteAcknowledged) result.pendingCleanupFileId = id;
      if (deleted?.ok) {
        const after = await fetch(`${url}/${encodeURIComponent(id)}`, {
          headers,
          signal: AbortSignal.timeout(10_000),
          redirect: 'error'
        }).catch(() => null);
        result.afterDeleteStatus = after?.status ?? null;
        const failure = after && !after.ok ? await after.json().catch(() => null) : null;
        result.afterDeleteErrorCode = failure?.error ? safeError(failure.error) : null;
        result.afterDeleteMissing =
          /not found|does not exist|no such file|deleted|invalid file_id/i.test(
            failure?.error?.message ?? ''
          );
        result.lifecycleVerified =
          result.retrieveStatus === 200 &&
          result.deleteAcknowledged &&
          (after?.status === 404 || result.afterDeleteMissing);
        if (after?.status === 200) result.pendingCleanupFileId = id;
        if (after?.body && !after.body.locked) await after.body.cancel();
      }
    }
  }
  return result;
}
try {
  // One physical connection. Every catalog read and any accidental write stays in this read-only transaction.
  await pool.query('BEGIN READ ONLY');
  await app.ready();
  const testedProviders = new Set();
  const image = imageFixture();
  for (const model of models) {
    stop.signal.throwIfAborted();
    const binding = await resolveAuthorizedModel(store, policy, principal, model);
    if (binding.model.ownerUserId !== null || binding.provider.ownerUserId !== null)
      throw Error('This diagnostic only uses explicitly selected shared models');
    if (binding.provider.spendLimitMicros !== null)
      throw Error('Use an isolated approved budget for spend-capped providers');
    if (!args.includes('--only-upstream')) {
      const started = Date.now();
      const request = inferenceBody(binding.route.protocol, model, image);
      const response = await app.inject({
        method: 'POST',
        url: request.url,
        headers: { authorization: `Bearer ${token}` },
        payload: request.body
      });
      const entry = {
        model,
        protocol: binding.route.protocol,
        status: response.statusCode,
        elapsedMs: Date.now() - started,
        recognizedGreen: /\bgreen\b/i.test(response.body),
        streamCompleted: response.headers['content-type']?.includes('event-stream')
          ? /"type"\s*:\s*"response.completed"/.test(response.body)
          : null,
        receipt: receipts.at(-1) ?? null
      };
      report.inference.push(entry);
      console.log(JSON.stringify(entry));
    }
    if (
      (binding.route.protocol !== 'openai.responses' && !args.includes('--files')) ||
      testedProviders.has(binding.provider.id)
    )
      continue;
    testedProviders.add(binding.provider.id);
    const key = credentials.resolve(binding.provider);
    const upstream = {
      provider: binding.provider.name,
      websocket:
        binding.route.protocol === 'openai.responses'
          ? await socketProbe(binding.provider.baseUrl, key, binding.route.upstreamModelId)
          : null,
      files: args.includes('--files')
        ? await fileProbe(binding.provider.baseUrl, key, async (fileId) => {
            if (fileReferenceFormat !== 'deepseek-chat' || binding.route.protocol !== 'openai.chat')
              return { tested: false };
            const response = await app.inject({
              method: 'POST',
              url: '/api/gateway/v1/chat/completions',
              headers: { authorization: `Bearer ${token}` },
              payload: {
                model,
                max_tokens: 256,
                messages: [
                  {
                    role: 'user',
                    content: [
                      {
                        type: 'text',
                        text: 'Name the main color of this image in one English word. Do not explain.'
                      },
                      { type: 'file', file_id: fileId }
                    ]
                  }
                ]
              }
            });
            return {
              tested: true,
              status: response.statusCode,
              recognizedGreen: /\bgreen\b/i.test(response.body),
              receipt: receipts.at(-1) ?? null
            };
          }).catch((e) => ({ error: safeError(e) }))
        : { tested: false }
    };
    report.upstream.push(upstream);
    console.log(JSON.stringify(upstream));
  }
  const binary = option('--tesseract', 'tesseract');
  try {
    const languages = execFileSync(binary, ['--list-langs'], { encoding: 'utf8', timeout: 10_000 })
      .split('\n')
      .slice(1)
      .map((s) => s.trim())
      .filter(Boolean);
    const canvas = createCanvas(1200, 220);
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, 1200, 220);
    context.fillStyle = 'black';
    context.font = '72px sans-serif';
    context.fillText('KeeCo OCR 2026', 55, 135);
    const tsv = execFileSync(binary, ['stdin', 'stdout', '-l', 'eng', '--psm', '6', 'tsv'], {
      input: canvas.toBuffer('image/png'),
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024
    });
    const words = tsv
      .split('\n')
      .slice(1)
      .map((line) => line.split('\t'))
      .filter((cells) => cells[0] === '5' && cells[11]?.trim())
      .map((cells) => ({
        text: cells[11],
        confidence: Number(cells[10]),
        box: cells.slice(6, 10).map(Number)
      }));
    report.ocr = {
      engine: execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10_000 }).split(
        '\n'
      )[0],
      languages,
      simplifiedChineseAvailable: languages.includes('chi_sim'),
      words,
      matched: /keeco ocr 2026/i.test(words.map((word) => word.text).join(' '))
    };
  } catch (error) {
    report.ocr = { error: safeError(error) };
  }
  console.log(JSON.stringify({ ocr: report.ocr }));
} catch (error) {
  report.error = safeError(error);
  process.exitCode = 1;
} finally {
  await app.close();
  await pool.query('ROLLBACK').catch(() => {});
  await pool.end();
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
  await mkdir(resolve(reportPath, '..'), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Sanitized report: ${reportPath}`);
}
