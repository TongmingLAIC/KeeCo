import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import {
  ASR_DEFAULT_MODE,
  AsrService,
  MemoryAsrStore,
  PgAsrStore,
  asrSettingsConfigured,
  asrUserConfigured,
  maskAsrValue,
  maskAsrConfig,
  parseDashScopeMessage,
  parseOpenAICompatibleMessage,
  parseXfyunRTASRMessage,
  validateAsrProviderConfig,
  xfyunRTASRSignature,
  type AsrCredentialCipher,
  type AsrSettings,
  type AsrStore,
  type AsrStreamClient
} from '@keeco/asr';

/**
 * P15 batch 4 contract: ASR domain validation, credential masking, service
 * merge/preference semantics, both store adapters (memory + PostgreSQL), and
 * the three upstream message parsers. Runs identically against the in-memory
 * and PostgreSQL adapters; each PostgreSQL case owns a disposable TEST schema.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const cipher: AsrCredentialCipher = (() => {
  const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
  return { seal: (v) => box.encrypt(v), open: (c) => box.decrypt(c) };
})();

const newIds = (): { tenantId: string; userId: string } => ({
  tenantId: `t-${randomBytes(3).toString('hex')}`,
  userId: `usr-${randomBytes(6).toString('hex')}`
});

describe('asr domain validation', () => {
  it('validates required fields per provider and rejects unknown fields', () => {
    expect(() =>
      validateAsrProviderConfig('xfyun_rtasr', { appId: 'a', apiKey: 'k' })
    ).not.toThrow();
    expect(() => validateAsrProviderConfig('xfyun_rtasr', { appId: 'a' })).toThrow();
    expect(() =>
      validateAsrProviderConfig('aliyun_dashscope', { apiKey: 'k', baseUrl: 'x' })
    ).toThrow();
    expect(() =>
      validateAsrProviderConfig('openai_compatible', {
        baseUrl: 'wss://example.com',
        apiKey: 'k',
        model: 'm',
        language: 'zh'
      })
    ).not.toThrow();
  });

  it('settings Configured requires enabled + valid provider config', () => {
    const base: AsrSettings = {
      tenantId: 't',
      enabled: true,
      provider: 'aliyun_dashscope',
      config: { apiKey: 'k' },
      updatedAt: null
    };
    expect(asrSettingsConfigured(base)).toBe(true);
    expect(asrSettingsConfigured({ ...base, enabled: false })).toBe(false);
    expect(asrSettingsConfigured({ ...base, config: {} })).toBe(false);
  });

  it('preference UserConfigured is NOT gated by tenant enabled', () => {
    expect(
      asrUserConfigured({
        tenantId: 't',
        userId: 'u',
        mode: 'stream',
        provider: 'aliyun_dashscope',
        config: { apiKey: 'k' }
      })
    ).toBe(true);
    expect(
      asrUserConfigured({
        tenantId: 't',
        userId: 'u',
        mode: 'stream',
        provider: '',
        config: {}
      })
    ).toBe(false);
  });

  it('masks sensitive values with lowercase configured/last4 (frontend contract)', () => {
    expect(maskAsrValue('sk-secret-value')).toEqual({ configured: true, last4: 'alue' });
    expect(maskAsrValue('abc')).toEqual({ configured: true, last4: 'abc' });
    expect(maskAsrValue('  ')).toEqual({ configured: false });
    const masked = maskAsrConfig({ apiKey: 'sk-secret-value', baseUrl: 'wss://x' });
    expect(masked.apiKey).toEqual({ configured: true, last4: 'alue' });
    expect(masked.baseUrl).toBe('wss://x');
  });
});

describe('asr outbound parsers', () => {
  it('computes the RTASR handshake signature (fixed vector)', () => {
    // md5hex("myappid1672531200") signed with HMAC-SHA1 under "mysecretkey".
    expect(xfyunRTASRSignature('mysecretkey', 'myappid' + '1672531200')).toBe(
      'WS4kfNGixP5VqsQ3Ajyod9mcyqs='
    );
  });

  it('parses RTASR messages: started ignored, error, partial/final by ls', () => {
    expect(parseXfyunRTASRMessage('{"action":"started"}')).toEqual([]);
    const error = parseXfyunRTASRMessage('{"action":"error","code":"101","desc":"bad"}');
    expect(error[0]?.kind).toBe('error');
    const partial = parseXfyunRTASRMessage(
      JSON.stringify({
        action: 'result',
        code: '0',
        data: JSON.stringify([{ ls: false, ws: [{ cw: [{ w: '你' }, { w: '好' }] }] }])
      })
    );
    expect(partial).toEqual([{ kind: 'partial', text: '你好' }]);
    const final = parseXfyunRTASRMessage(
      JSON.stringify({
        action: 'result',
        code: '0',
        data: JSON.stringify([{ ls: true, ws: [{ cw: [{ w: '完' }] }] }])
      })
    );
    expect(final).toEqual([{ kind: 'final', text: '完' }]);
    expect(parseXfyunRTASRMessage('not json')[0]?.kind).toBe('error');
  });

  it('parses DashScope messages: started ignored, finished ends, sentence_end finals', () => {
    expect(parseDashScopeMessage('{"header":{"event":"task-started"}}')).toEqual([]);
    expect(parseDashScopeMessage('{"header":{"event":"task-finished"}}')).toEqual([
      { kind: 'ended' }
    ]);
    expect(
      parseDashScopeMessage(
        '{"header":{"event":"result-generated"},"payload":{"output":{"sentence":{"heartbeat":true}}}}'
      )
    ).toEqual([]);
    expect(
      parseDashScopeMessage(
        '{"header":{"event":"result-generated"},"payload":{"output":{"sentence":{"text":"hi","sentence_end":true}}}}'
      )
    ).toEqual([{ kind: 'final', text: 'hi' }]);
    const failed = parseDashScopeMessage(
      '{"header":{"event":"task-failed","error_code":"E","error_message":"boom"}}'
    );
    expect(failed[0]?.kind).toBe('error');
  });

  it('parses OpenAI-compatible messages by suffix family', () => {
    expect(parseOpenAICompatibleMessage('{"type":"session.created"}')).toEqual([null, false]);
    expect(
      parseOpenAICompatibleMessage(
        '{"type":"conversation.item.input_audio_transcription.delta","delta":"he"}'
      )
    ).toEqual([{ kind: 'partial', text: 'he' }, true]);
    expect(
      parseOpenAICompatibleMessage(
        '{"type":"conversation.item.input_audio_transcription.completed","transcript":"hello"}'
      )
    ).toEqual([{ kind: 'final', text: 'hello' }, true]);
    const [errorEvent, meaningful] = parseOpenAICompatibleMessage(
      '{"type":"error","error":{"message":"quota"}}'
    );
    expect(meaningful).toBe(true);
    expect(errorEvent?.kind).toBe('error');
  });
});

function contractSuite(label: string, make: () => Promise<{ store: AsrStore }>): void {
  describe(`asr store (${label})`, () => {
    it('missing rows return zero values (browser default, not configured)', async () => {
      const { store } = await make();
      const ids = newIds();
      const settings = await store.getSettings(ids.tenantId);
      expect(settings.enabled).toBe(false);
      expect(settings.provider).toBe('');
      expect(settings.config).toEqual({});
      const preference = await store.getPreference(ids.tenantId, ids.userId);
      expect(preference.mode).toBe(ASR_DEFAULT_MODE);
      expect(preference.provider).toBe('');
    });

    it('seals sensitive fields at rest and opens them on read', async () => {
      const { store } = await make();
      const ids = newIds();
      await store.upsertSettings(ids.tenantId, {
        tenantId: ids.tenantId,
        enabled: true,
        provider: 'aliyun_dashscope',
        config: { apiKey: 'sk-live-secret' },
        updatedAt: null
      });
      const read = await store.getSettings(ids.tenantId);
      expect(read.enabled).toBe(true);
      expect(read.config.apiKey).toBe('sk-live-secret');
      // At-rest bytes must not be the plaintext (inspect the stored row).
      if (store instanceof MemoryAsrStore) {
        const raw = (store as unknown as { settings: Map<string, AsrSettings> }).settings.get(
          ids.tenantId
        );
        expect(raw?.config.apiKey).not.toBe('sk-live-secret');
      }
      if (store instanceof PgAsrStore) {
        const pool = (store as unknown as { pool: import('pg').Pool }).pool;
        const row = await pool.query<{ provider_config: { apiKey: string } }>(
          'SELECT provider_config FROM asr_settings WHERE tenant_id = $1',
          [ids.tenantId]
        );
        expect(row.rows[0]?.provider_config.apiKey).not.toBe('sk-live-secret');
      }
    });

    it('upserts idempotently and clears emptied credentials', async () => {
      const { store } = await make();
      const ids = newIds();
      const write = async (apiKey: string) =>
        store.upsertSettings(ids.tenantId, {
          tenantId: ids.tenantId,
          enabled: true,
          provider: 'aliyun_dashscope',
          config: { apiKey },
          updatedAt: null
        });
      await write('sk-one');
      await write('sk-two');
      expect((await store.getSettings(ids.tenantId)).config.apiKey).toBe('sk-two');
      await write('');
      expect((await store.getSettings(ids.tenantId)).config.apiKey).toBe('');
    });

    it('persists preferences per tenant+user with invalid modes read back as browser', async () => {
      const { store } = await make();
      const ids = newIds();
      await store.upsertPreference(ids.tenantId, ids.userId, {
        tenantId: ids.tenantId,
        userId: ids.userId,
        mode: 'stream',
        provider: 'openai_compatible',
        config: { baseUrl: 'wss://x', apiKey: 'k' }
      });
      const read = await store.getPreference(ids.tenantId, ids.userId);
      expect(read.mode).toBe('stream');
      expect(read.provider).toBe('openai_compatible');
      expect(read.config.apiKey).toBe('k');
      // Another user stays at defaults.
      const other = await store.getPreference(
        ids.tenantId,
        `usr-${randomBytes(4).toString('hex')}`
      );
      expect(other.mode).toBe('browser');
    });
  });
}

contractSuite('memory', () => Promise.resolve({ store: new MemoryAsrStore(cipher) }));

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('asr store (PostgreSQL)', () => {
  async function makePg(): Promise<{ store: AsrStore }> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `asr_test_${randomBytes(8).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrate(pool, resolve('migrations'), schema);
    return { store: new PgAsrStore(pool, cipher) };
  }

  contractSuite('pg', makePg);
});

describe('asr service', () => {
  const make = (): { service: AsrService; ids: { tenantId: string; userId: string } } => ({
    service: new AsrService(new MemoryAsrStore(cipher)),
    ids: newIds()
  });

  it('updateSettings merges and keeps stored credentials left empty', async () => {
    const { service, ids } = make();
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://x', apiKey: 'sk-first', model: 'm1' }
    });
    // Redacted round-trip: apiKey omitted keeps the stored value.
    const view = await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://x', model: 'm2' }
    });
    expect(view.configured).toBe(true);
    expect(view.providerConfig.apiKey).toEqual({ configured: true, last4: 'irst' });
    expect(view.providerConfig.model).toBe('m2');
  });

  it('updateSettings preserves omitted fields of the same provider and clears an explicit empty optional value', async () => {
    const { service, ids } = make();
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'openai_compatible',
      providerConfig: {
        baseUrl: 'wss://example.test',
        apiKey: 'first-secret',
        language: 'zh',
        model: 'old'
      }
    });
    await service.updateSettings(ids.tenantId, {
      enabled: false,
      provider: 'openai_compatible',
      providerConfig: { model: '', apiKey: 'replacement' }
    });
    const read = await service.getSettingsView(ids.tenantId);
    expect(read.providerConfig).toEqual({
      baseUrl: 'wss://example.test',
      language: 'zh',
      apiKey: { configured: true, last4: 'ment' }
    });
    await expect(
      service.updateSettings(ids.tenantId, {
        enabled: false,
        provider: 'aliyun_dashscope',
        providerConfig: {}
      })
    ).rejects.toMatchObject({ code: 'asr_invalid' });
    expect(await service.getSettingsView(ids.tenantId)).toEqual(read);
  });

  it('updateSettings rejects incompatible WebSocket addresses before storing the provider', async () => {
    const { service, ids } = make();
    for (const baseUrl of ['https://example.test', 'wss://user:secret@example.test']) {
      await expect(
        service.updateSettings(ids.tenantId, {
          enabled: true,
          provider: 'openai_compatible',
          providerConfig: { baseUrl, apiKey: 'test' }
        })
      ).rejects.toMatchObject({ code: 'asr_invalid' });
    }
    expect((await service.getSettingsView(ids.tenantId)).provider).toBe('');
  });

  it('getSettingsView surfaces a credential read error instead of an unconfigured form', async () => {
    const { ids } = make();
    const store = new MemoryAsrStore({
      seal: cipher.seal,
      open: () => {
        throw new Error('decrypt failed');
      }
    });
    await store.upsertSettings(ids.tenantId, {
      tenantId: ids.tenantId,
      enabled: true,
      provider: 'aliyun_dashscope',
      config: { apiKey: 'secret' },
      updatedAt: null
    });
    const service = new AsrService(store);
    await expect(service.getSettingsView(ids.tenantId)).rejects.toMatchObject({
      code: 'asr_settings_read',
      message: '无法读取语音识别配置。'
    });
  });

  it('updateSettings rejects unknown providers and invalid configs with legacy messages', async () => {
    const { service, ids } = make();
    await expect(
      service.updateSettings(ids.tenantId, {
        enabled: true,
        provider: 'bogus',
        providerConfig: {}
      })
    ).rejects.toMatchObject({ code: 'asr_invalid', message: '不支持的语音识别供应商。' });
    await expect(
      service.updateSettings(ids.tenantId, {
        enabled: true,
        provider: 'aliyun_dashscope',
        providerConfig: {}
      })
    ).rejects.toMatchObject({
      code: 'asr_invalid',
      message: '供应商配置缺少必填字段或包含未知字段。'
    });
  });

  it('updatePreference: mode-only preserves stored config; empty provider clears it', async () => {
    const { service, ids } = make();
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-personal' }
    });
    // Mode-only update keeps the stored personal configuration.
    await service.updatePreference(ids.tenantId, ids.userId, { mode: 'browser' });
    let view = await service.getPreferenceView(ids.tenantId, ids.userId);
    expect(view.mode).toBe('browser');
    expect(view.provider).toBe('aliyun_dashscope');
    expect(view.configured).toBe(true);
    // Sensitive field left empty on the SAME provider keeps the stored value.
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: '' }
    });
    view = await service.getPreferenceView(ids.tenantId, ids.userId);
    expect(view.providerConfig.apiKey).toEqual({ configured: true, last4: 'onal' });
    // Explicit empty provider clears the personal configuration.
    await service.updatePreference(ids.tenantId, ids.userId, { mode: 'stream', provider: '' });
    view = await service.getPreferenceView(ids.tenantId, ids.userId);
    expect(view.provider).toBe('');
    expect(view.configured).toBe(false);
  });

  it('updatePreference rejects unknown config fields and invalid modes', async () => {
    const { service, ids } = make();
    await expect(
      service.updatePreference(ids.tenantId, ids.userId, {
        mode: 'stream',
        provider: 'aliyun_dashscope',
        providerConfig: { nope: 'x' }
      })
    ).rejects.toMatchObject({ code: 'asr_invalid', message: '供应商配置包含未知字段。' });
    await expect(
      service.updatePreference(ids.tenantId, ids.userId, { mode: 'bogus' })
    ).rejects.toMatchObject({ code: 'asr_invalid', message: '无效的语音识别模式。' });
  });

  it('normalizes a padded recognition mode before storing it', async () => {
    const { service, ids } = make();
    await service.updatePreference(ids.tenantId, ids.userId, { mode: ' stream ' });
    expect((await service.getPreferenceView(ids.tenantId, ids.userId)).mode).toBe('stream');
  });

  it('updatePreference rejects incompatible WebSocket addresses and non-string config values', async () => {
    const { service, ids } = make();
    for (const baseUrl of ['https://example.test', 'wss://user:secret@example.test', 'not-a-url']) {
      await expect(
        service.updatePreference(ids.tenantId, ids.userId, {
          mode: 'stream',
          provider: 'openai_compatible',
          providerConfig: { baseUrl, apiKey: 'sk-personal' }
        })
      ).rejects.toMatchObject({
        code: 'asr_invalid',
        message: '服务地址须使用 ws:// 或 wss:// 且不能包含用户名或密码。'
      });
    }
    await expect(
      service.updatePreference(ids.tenantId, ids.userId, {
        mode: 'stream',
        provider: 'openai_compatible',
        providerConfig: { baseUrl: 123 as unknown as string, apiKey: 'sk-personal' }
      })
    ).rejects.toMatchObject({ code: 'asr_invalid' });
    expect((await service.getPreferenceView(ids.tenantId, ids.userId)).provider).toBe('');
  });

  it('openStream resolves personal-over-tenant, falls back, and fails unconfigured', async () => {
    const { service, ids } = make();
    const stubClient: AsrStreamClient = {
      sendAudio: () => Promise.resolve(),
      finish: () => Promise.resolve(),
      events: () => ({ async *[Symbol.asyncIterator]() {} }),
      close: () => Promise.resolve()
    };
    let dialed: AsrSettings | null = null;
    service.setClientFactory((settings) => {
      dialed = settings;
      return Promise.resolve(stubClient);
    });
    // Nothing configured.
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_not_configured',
      message: '流式语音识别未配置'
    });
    // Tenant configured but disabled → still not configured.
    await service.updateSettings(ids.tenantId, {
      enabled: false,
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-tenant' }
    });
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_not_configured'
    });
    // Complete personal config wins and bypasses the tenant enabled flag.
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-personal' }
    });
    const opened = await service.openStream(ids.tenantId, ids.userId);
    expect(opened.client).toBe(stubClient);
    expect(dialed!.config.apiKey).toBe('sk-personal');
    expect(dialed!.enabled).toBe(true);
    // Incomplete personal config falls back to the tenant settings.
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://x' }
    });
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_not_configured'
    });
    // Enable the tenant → fallback dials the tenant credentials.
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'aliyun_dashscope',
      providerConfig: {}
    });
    await service.openStream(ids.tenantId, ids.userId);
    expect(dialed!.config.apiKey).toBe('sk-tenant');
  });

  it('openStream wraps dial failures as asr_upstream_unavailable', async () => {
    const { service, ids } = make();
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-tenant' }
    });
    service.setClientFactory(() => Promise.reject(new Error('dial boom')));
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_upstream_unavailable',
      message: '语音识别上游连接失败。'
    });
  });
});

describe('asr outbound dialers over a local ws server', () => {
  it('dialAliyunDashScopeAt performs the run-task handshake then streams binary audio', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    const seen: { runTask?: Record<string, unknown>; audio?: Buffer; finish?: boolean } = {};
    server.on('connection', (socket, request) => {
      expect(request.headers.authorization).toBe('Bearer sk-test');
      socket.on('message', (raw: Buffer, isBinary: boolean) => {
        if (isBinary) {
          seen.audio = raw;
          socket.send(
            JSON.stringify({
              header: { event: 'result-generated' },
              payload: { output: { sentence: { text: '你好', sentence_end: true } } }
            })
          );
          return;
        }
        const message = JSON.parse(raw.toString('utf8')) as {
          header: { action: string; task_id: string };
        };
        if (message.header.action === 'run-task') {
          seen.runTask = message as unknown as Record<string, unknown>;
          socket.send(
            JSON.stringify({ header: { event: 'task-started', task_id: message.header.task_id } })
          );
        }
        if (message.header.action === 'finish-task') seen.finish = true;
      });
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialAliyunDashScopeAt } = await import('@keeco/asr');
    const client = await dialAliyunDashScopeAt(
      { apiKey: 'sk-test' },
      `ws://127.0.0.1:${address.port}/api-ws/v1/inference`
    );
    cleanup.push(() => client.close());
    expect(seen.runTask).toMatchObject({
      header: { action: 'run-task', streaming: 'duplex' },
      payload: {
        model: 'paraformer-realtime-v2',
        parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }
      }
    });
    const events: string[] = [];
    const drain = (async () => {
      for await (const event of client.events()) events.push(`${event.kind}:${event.text ?? ''}`);
    })();
    await client.sendAudio(Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(events).toContain('final:你好'));
    await client.finish();
    await vi.waitFor(() => expect(seen.finish).toBe(true));
    await client.close();
    await drain;
  });

  it('dialOpenAICompatible appends model/language query and sends realtime frames', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    const seen: {
      url: string | undefined;
      auth: string | undefined;
      beta: string | undefined;
      frames: string[];
    } = { url: undefined, auth: undefined, beta: undefined, frames: [] };
    server.on('connection', (socket, request) => {
      seen.url = request.url;
      seen.auth = request.headers.authorization;
      seen.beta = request.headers['openai-beta'] as string;
      socket.on('message', (raw: Buffer) => {
        seen.frames.push(raw.toString('utf8'));
        socket.send(
          JSON.stringify({
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: 'done'
          })
        );
      });
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialOpenAICompatible } = await import('@keeco/asr');
    const client = await dialOpenAICompatible({
      baseUrl: `ws://127.0.0.1:${address.port}/v1/realtime`,
      apiKey: 'sk-openai',
      model: 'gpt-4o-transcribe',
      language: 'zh'
    });
    cleanup.push(() => client.close());
    expect(seen.auth).toBe('Bearer sk-openai');
    expect(seen.beta).toBe('realtime=v1');
    expect(seen.url).toContain('model=gpt-4o-transcribe');
    expect(seen.url).toContain('language=zh');
    const events: string[] = [];
    const drain = (async () => {
      for await (const event of client.events()) events.push(`${event.kind}:${event.text ?? ''}`);
    })();
    await client.sendAudio(Buffer.from([9, 9]));
    await vi.waitFor(() => expect(events).toContain('final:done'));
    expect(seen.frames[0]).toEqual(
      JSON.stringify({
        type: 'input_audio_buffer.append',
        audio: Buffer.from([9, 9]).toString('base64')
      })
    );
    await client.finish();
    await vi.waitFor(() => expect(seen.frames).toContain('{"type":"input_audio_buffer.commit"}'));
    await client.close();
    await drain;
  });

  it('dialOpenAICompatible rejects non-ws base URLs', async () => {
    const { dialOpenAICompatible } = await import('@keeco/asr');
    await expect(
      dialOpenAICompatible({ baseUrl: 'https://api.example.com', apiKey: 'k' })
    ).rejects.toThrow('baseUrl must be a ws:// or wss:// URL');
  });
});
