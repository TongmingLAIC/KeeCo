import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { configSchema } from '@keeco/config';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { ASR_STREAM_PROTOCOL } from '../apps/api/src/asr.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-asr-test-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  let locked = false;
  const hostKey = {
    id: 'isolated-asr',
    state: async () => (locked ? ('locked' as const) : ('available' as const)),
    current: async () => ({ keyId: 'isolated-asr', key }),
    historical: async () => null,
    close: async () => {}
  };
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_asr'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  let runtime: PersonalLocalRuntime;
  const boot = async () => {
    runtime = await startPersonalLocal(config, { hostKey, admissionRuns: true });
    const b = await runtime.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-asr' });
    return {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_asr=${b.token}`
    };
  };
  let headers = await boot();
  cleanup.push(() => runtime.close());
  const get = (url: string, custom = headers) => runtime.app.inject({ url, headers: custom });
  const post = (payload: object) =>
    runtime.app.inject({
      method: 'POST',
      url: '/api/self/v1/asr-preference/update',
      headers,
      payload
    });
  return {
    get,
    post,
    runtime: () => runtime,
    headers: () => headers,
    lock: () => {
      locked = true;
    },
    restart: async () => {
      await runtime.close();
      headers = await boot();
    }
  };
}

// The owner, its reopened host and an independent owner each run full migrations.
it('stores meeting attachments in the isolated local byte owner and restores them after restart', async () => {
  const w = await world();
  const content = Buffer.from('会议结论：下周继续核验。');
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), '会议转写.txt');
  const request = new Request('http://localhost', { method: 'POST', body: form });
  const payload = Buffer.from(await request.arrayBuffer());
  const response = await w.runtime().app.inject({
    method: 'POST',
    url: '/api/self/v1/agent-attachments',
    headers: { ...w.headers(), 'content-type': request.headers.get('content-type')! },
    payload
  });
  expect(response.statusCode, response.body).toBe(201);
  const file = response.json();
  expect(file).toMatchObject({
    name: '会议转写.txt',
    status: 'ready',
    mediaType: 'text/plain',
    sizeBytes: content.length
  });
  expect(file.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const url = `/api/self/v1/agent-attachments/download?attachmentId=${file.id}`;
  expect((await w.get(url)).rawPayload.equals(content)).toBe(true);
  expect(
    (await w.get(url, { host: '127.0.0.1', origin: 'http://127.0.0.1', cookie: '' })).statusCode
  ).toBe(401);
  const denied = await w.runtime().app.inject({
    method: 'POST',
    url: '/api/self/v1/agent-attachments',
    headers: {
      host: '127.0.0.1',
      cookie: w.headers().cookie,
      'content-type': request.headers.get('content-type')!
    },
    payload
  });
  expect(denied.statusCode).toBe(403);
  await w.restart();
  expect((await w.get(url)).rawPayload.equals(content)).toBe(true);
  const other = await world();
  expect((await other.get(url)).statusCode).toBe(404);
}, 120_000);

it('mounts personal ASR with encrypted account-owned persistence, masked reads and fail-closed keys', async () => {
  const w = await world();
  const me = (await w.get('/api/v1/me')).json();
  expect(me.unavailableFeatures).not.toContain('asr');
  expect((await w.get('/api/self/v1/asr-preference')).json()).toMatchObject({
    mode: 'stream',
    configured: false
  });
  const response = await w.post({
    mode: 'stream',
    provider: 'aliyun_dashscope',
    providerConfig: { apiKey: 'isolated-private-asr-key' }
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.body).not.toContain('isolated-private-asr-key');
  const db = w.runtime().runtime.context.sqliteDatabase;
  const rows = (await db.query('SELECT * FROM asr_user_preferences')).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]?.['account_id']).toBe(me.ownerId);
  expect(JSON.stringify(rows)).not.toContain('isolated-private-asr-key');
  await db.query('UPDATE asr_user_preferences SET provider=? WHERE account_id=?', [
    'xfyun_rtasr',
    me.ownerId
  ]);
  expect((await w.get('/api/self/v1/asr-preference')).statusCode).toBe(500);
  await db.query('UPDATE asr_user_preferences SET provider=? WHERE account_id=?', [
    'aliyun_dashscope',
    me.ownerId
  ]);
  await w.restart();
  expect((await w.get('/api/self/v1/asr-preference')).json()).toMatchObject({
    configured: true,
    providerConfig: { apiKey: { configured: true, last4: '-key' } }
  });
  expect(
    (
      await w.post({ mode: 'stream', provider: 'aliyun_dashscope', providerConfig: { apiKey: '' } })
    ).json().configured
  ).toBe(true);
  expect(
    (
      await w.post({
        mode: 'stream',
        provider: 'xfyun_rtasr',
        providerConfig: { appId: 'test-app' }
      })
    ).json().configured
  ).toBe(false);
  w.lock();
  const locked = await w.get('/api/self/v1/asr-preference');
  expect(locked.statusCode).toBe(503);
  expect(locked.body).not.toContain('test-app');
});

it('rejects unauthenticated, foreign-origin and management requests', async () => {
  const w = await world();
  expect(
    (
      await w.get('/api/self/v1/asr-preference', {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: ''
      })
    ).statusCode
  ).toBe(401);
  expect(
    (await w.get('/api/self/v1/asr-preference', { ...w.headers(), origin: 'https://foreign.test' }))
      .statusCode
  ).toBe(403);
  expect((await w.get('/api/center/v1/settings/asr')).statusCode).toBe(403);
  expect((await w.post({ mode: 'stream', provider: 42 })).statusCode).toBe(400);
  expect(
    (await w.post({ mode: 'stream', providerConfig: { apiKey: { configured: true } } })).statusCode
  ).toBe(400);
  expect(
    (
      await w.runtime().app.inject({
        method: 'POST',
        url: '/api/self/v1/asr-preference/update',
        headers: { host: '127.0.0.1', cookie: w.headers().cookie },
        payload: { mode: 'stream' }
      })
    ).statusCode
  ).toBe(403);
});

it('relays real WebSocket PCM and final text through the local entry and stops after revocation', async () => {
  const w = await world();
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const c of upstream.clients) c.terminate();
        upstream.close(() => resolve());
      })
  );
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  let audioBytes = 0;
  upstream.on('connection', (socket, req) => {
    expect(req.headers.authorization).toBe('Bearer isolated-upstream-key');
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input_audio_buffer.append')
        audioBytes += Buffer.from(frame.audio, 'base64').length;
      if (frame.type === 'input_audio_buffer.commit') {
        socket.send(
          JSON.stringify({ type: 'transcription.completed', transcript: '隔离语音转写成功。' })
        );
        socket.close();
      }
    });
  });
  expect(
    (
      await w.post({
        mode: 'stream',
        provider: 'openai_compatible',
        providerConfig: {
          baseUrl: `ws://127.0.0.1:${address.port}`,
          apiKey: 'isolated-upstream-key'
        }
      })
    ).statusCode
  ).toBe(200);
  const connect = () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${w.runtime().port}/api/self/v1/asr-stream`,
      ASR_STREAM_PROTOCOL,
      { headers: w.headers() }
    );
    cleanup.push(async () => {
      ws.terminate();
    });
    return ws;
  };
  const ws = connect();
  const frames: { type: string; text?: string }[] = [];
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    frames.push(frame);
    if (frame.type === 'ready') {
      ws.send(Buffer.alloc(3200, 1));
      ws.send(JSON.stringify({ type: 'stop' }));
    }
  });
  await once(ws, 'close');
  expect(audioBytes).toBe(3200);
  expect(frames).toContainEqual({ type: 'final', text: '隔离语音转写成功。' });
  expect(frames).toContainEqual({ type: 'ended' });
  const active = connect();
  await once(active, 'message');
  const closed = once(active, 'close');
  await w
    .runtime()
    .runtime.context.sqliteDatabase.query(
      'UPDATE host_access_sessions SET revoked_at=? WHERE revoked_at IS NULL',
      [new Date().toISOString()]
    );
  await closed;
  expect(active.readyState).toBe(WebSocket.CLOSED);
});
