import { openMobileLocalIdentity } from '../apps/mobile/host/local-identity.js';
import { mobileTestOwnerOptions } from './helpers/mobile-secrets.js';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { newEntityId } from '@keeco/ids';
import { AsrEventQueue, type AsrStreamClient } from '@keeco/asr/portable';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import { openTrustedSpeech } from '../apps/mobile/host/trusted-speech-entries.js';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';

async function fixture() {
  const driver = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  const owners = await openMobileLocalIdentity(driver, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 60000,
    ...mobileTestOwnerOptions(newEntityId()),
    crypto: {
      sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
      randomUrlSafeToken: () => randomBytes(32).toString('base64url')
    }
  });
  const owner = await owners.ensure();
  let current: TrustedLocalOwnerView = {
    ...(await owners.view(owner)),
    scope: { tenantId: owner.tenantId, userId: owner.userId, status: 'active' }
  };
  const key = randomBytes(32);
  const secrets = {
    activeKeyId: () => 'test-only',
    sealedByActiveKey: () => true,
    sealAad(plaintext: string, aad: string) {
      const nonce = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(aad));
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64');
    },
    openAad(value: string, aad: string) {
      const bytes = Buffer.from(value, 'base64'),
        cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(aad));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
    }
  };
  const events = new AsrEventQueue();
  const client: AsrStreamClient = {
    sendAudio: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    events: () => events.iterator(),
    close: vi.fn(async () => {
      events.end();
    })
  };
  const options = {
    driver,
    secrets,
    resolveCurrent: async () => current,
    nativeDial: vi.fn(async () => {
      throw new Error('not_used');
    }),
    connectedModels: { speechModels: async () => [], openSpeech: async () => client }
  };
  const host = await openTrustedSpeech(options);
  const call = (op: string, payload: object = {}) => host.entries.get(op)!(payload);
  return {
    host,
    call,
    driver,
    options,
    client,
    events,
    setAccount: () => {
      current = { ...current, ownerId: newEntityId() };
    }
  };
}

it('persists personal speech preferences through the shared encrypted owner and returns masked values', async () => {
  const f = await fixture();
  try {
    const saved = await f.call('speech.preference.save', {
      mode: 'stream',
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://speech.invalid', apiKey: 'test-only-secret' }
    });
    expect(saved).toMatchObject({
      configured: true,
      providerConfig: { apiKey: { configured: true, last4: 'cret' } }
    });
    expect(
      JSON.stringify((await f.driver.query('SELECT * FROM asr_user_preferences', [])).rows)
    ).not.toContain('test-only-secret');
    await f.host.dispose();
    const restored = await openTrustedSpeech(f.options);
    try {
      expect(await restored.entries.get('speech.preference.get')!({})).toEqual(saved);
    } finally {
      await restored.dispose();
    }
  } finally {
    await f.host.dispose();
    await f.driver.close();
  }
});

it('preserves final speech events after finish and prevents another account from sending frames', async () => {
  const f = await fixture();
  try {
    const { streamId } = (await f.call('speech.open', { modelId: 'connected/test' })) as {
      streamId: string;
    };
    await f.call('speech.send', { streamId, pcmBase64: 'AQACAA==' });
    expect(f.client.sendAudio).toHaveBeenCalledWith(new Uint8Array([1, 0, 2, 0]));
    await f.call('speech.finish', { streamId });
    f.events.push({ kind: 'final', text: '服务返回尾句' });
    f.events.push({ kind: 'ended' });
    await vi.waitFor(async () =>
      expect(await f.call('speech.poll', { streamId })).toMatchObject({
        events: [{ type: 'final', text: '服务返回尾句' }, { type: 'ended' }]
      })
    );
    f.setAccount();
    expect(await f.call('speech.send', { streamId, pcmBase64: 'AQACAA==' })).toMatchObject({
      ok: false,
      status: 503
    });
    expect(f.client.sendAudio).toHaveBeenCalledOnce();
  } finally {
    await f.host.dispose();
    await f.driver.close();
  }
});

it('arms expiry only for live or recently ended speech and honors the last audio frame', async () => {
  vi.useFakeTimers();
  const f = await fixture();
  try {
    expect(vi.getTimerCount()).toBe(0);
    const { streamId } = (await f.call('speech.open', { modelId: 'connected/test' })) as {
      streamId: string;
    };
    await vi.advanceTimersByTimeAsync(290_000);
    await f.call('speech.send', { streamId, pcmBase64: 'AQACAA==' });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(f.client.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.client.close).toHaveBeenCalledOnce();
    expect(await f.call('speech.poll', { streamId })).toMatchObject({
      events: [{ type: 'error' }]
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await f.call('speech.poll', { streamId })).toMatchObject({ ok: false, status: 503 });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await f.host.dispose();
    await f.driver.close();
    vi.useRealTimers();
  }
});

it('does not report unsupported personal providers as successfully saved', async () => {
  const f = await fixture();
  try {
    expect(
      await f.call('speech.preference.save', {
        mode: 'stream',
        provider: 'xfyun_rtasr',
        providerConfig: {}
      })
    ).toMatchObject({ ok: false, status: 400 });
    expect(await f.call('speech.preference.get')).toMatchObject({ configured: false });
  } finally {
    await f.host.dispose();
    await f.driver.close();
  }
});

it('settles a timed out open before bridge expiry and closes its late provider', async () => {
  const f = await fixture();
  let release!: (client: AsrStreamClient) => void;
  f.options.connectedModels.openSpeech = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  vi.useFakeTimers();
  try {
    const result = f.call('speech.open', { modelId: 'connected/test' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await result).toMatchObject({ ok: false, status: 503 });
    release(f.client);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.client.close).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await f.host.dispose();
    await f.driver.close();
  }
});

it('cancels an in-flight open on disposal and closes a provider that arrives later', async () => {
  const f = await fixture();
  let release!: (client: AsrStreamClient) => void;
  f.options.connectedModels.openSpeech = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const result = f.call('speech.open', { modelId: 'connected/test' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await f.host.dispose();
  expect(await result).toMatchObject({ ok: false, status: 503 });
  release(f.client);
  await vi.waitFor(() => expect(f.client.close).toHaveBeenCalled());
  await f.driver.close();
});
