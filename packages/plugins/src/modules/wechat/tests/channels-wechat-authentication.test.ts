import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { ChannelRegistry } from '@keeco/channels';
import { describe, expect, it } from 'vitest';
import {
  decodeWechatEvent,
  createWechatChannelAdapter,
  verifyWechatEvent,
  wechatEncrypt
} from '@keeco/plugins/connections/channels/wechat';

const credentials = {
  appId: 'wx-configured',
  appSecret: '',
  token: 'configured-callback-token',
  encodingAesKey: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
};
const message =
  '<xml><FromUserName>sender</FromUserName><CreateTime>123</CreateTime><MsgType>text</MsgType><Content>hello</Content><MsgId>456</MsgId></xml>';
const base = { timestamp: '123', nonce: 'callback-nonce' };
const hash = (...parts: string[]) => createHash('sha1').update(parts.sort().join('')).digest('hex');
const signature = hash(credentials.token, base.timestamp, base.nonce);
const decode = (query: Parameters<typeof decodeWechatEvent>[1], body = message) =>
  decodeWechatEvent(credentials, query, Buffer.from(body));

describe('WeChat authenticated plaintext and encrypted callbacks', () => {
  it('keeps app-secret-only outbound delivery available while refusing callbacks without their token', async () => {
    const paths: string[] = [];
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        paths.push(new URL(request.url!, 'http://127.0.0.1').pathname);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify(paths.length === 1 ? { access_token: 'isolated-token' } : { errcode: 0 })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing isolated server address');
      const adapter = createWechatChannelAdapter({
        apiBase: `http://127.0.0.1:${address.port}`,
        credentials: {
          async resolve() {
            return {
              tenantId: 'isolated-channel-owner',
              provider: 'wechat',
              appId: credentials.appId,
              appSecret: 'isolated-app-secret',
              verificationToken: '',
              encryptKey: '',
              botOpenId: '',
              groupMentions: false,
              timestampWindowSec: 300,
              agentId: 0
            };
          }
        }
      });
      if (!adapter.sender) throw new Error('Missing outbound sender');
      await adapter.sender.send({
        tenantId: 'isolated-channel-owner',
        provider: 'wechat',
        accountId: credentials.appId,
        providerConversation: 'user:sender',
        text: 'isolated delivery'
      });
      expect(paths).toEqual(['/cgi-bin/token', '/cgi-bin/message/custom/send']);
      if (!adapter.decoder) throw new Error('Missing callback decoder');
      await expect(
        adapter.decoder.decode(
          'isolated.example',
          { ...base, signature, query: { ...base, signature } },
          Buffer.from(message)
        )
      ).rejects.toMatchObject({ code: 'channel_event_credentials' });
      const verifier = new ChannelRegistry([adapter]).verifier('wechat');
      if (!verifier) throw new Error('Missing callback verifier');
      await expect(
        verifier.verify('isolated.example', { ...base, signature, echostr: 'challenge' })
      ).rejects.toMatchObject({ code: 'channel_event_credentials' });
      expect(paths).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
  it('accepts the plaintext signature over token, timestamp and nonce', () => {
    expect(decode({ ...base, signature }).message).toMatchObject({
      text: 'hello',
      accountId: credentials.appId,
      providerUserId: 'sender'
    });
  });
  it.each([{}, { ...base }, { ...base, signature: '0'.repeat(40) }])(
    'refuses unsigned or forged plaintext before message or binding admission: %j',
    (query) => {
      expect(() => decode(query)).toThrowError(
        expect.objectContaining({ code: 'channel_event_unauthorized' })
      );
      expect(() => decode(query, message.replace('hello', 'bind a1b2c3'))).toThrowError(
        expect.objectContaining({ code: 'channel_event_unauthorized' })
      );
    }
  );
  it.each(['timestamp', 'nonce'] as const)(
    'refuses a missing %s even with its calculated signature',
    (missing) => {
      const query = { ...base, [missing]: '' };
      expect(() =>
        decode({ ...query, signature: hash(credentials.token, query.timestamp, query.nonce) })
      ).toThrowError(expect.objectContaining({ code: 'channel_event_unauthorized' }));
    }
  );
  it('refuses an app-id-only configuration even when the caller computes the empty-token hash', () => {
    expect(() =>
      decodeWechatEvent(
        { ...credentials, token: '' },
        { ...base, signature: hash('', base.timestamp, base.nonce) },
        Buffer.from(message)
      )
    ).toThrowError(expect.objectContaining({ code: 'channel_event_credentials' }));
  });
  it('uses msg_signature for encrypted callbacks and does not confuse the outer plaintext signature with it', () => {
    const encrypted = wechatEncrypt(credentials.encodingAesKey, message, credentials.appId);
    const body = `<xml><Encrypt>${encrypted}</Encrypt></xml>`;
    const msg_signature = hash(credentials.token, base.timestamp, base.nonce, encrypted);
    expect(
      decode({ ...base, signature, msg_signature, encrypt_type: 'aes' }, body).message?.text
    ).toBe('hello');
    expect(() => decode({ ...base, signature: msg_signature }, body)).toThrowError(
      expect.objectContaining({ code: 'channel_event_unauthorized' })
    );
    expect(() => decode({ ...base, signature, msg_signature: '0'.repeat(40) }, body)).toThrowError(
      expect.objectContaining({ code: 'channel_event_unauthorized' })
    );
  });
  it.each([{ encrypt_type: 'aes' }, { msg_signature: '0'.repeat(40) }])(
    'refuses to downgrade an encrypted callback to plaintext: %j',
    (mode) => {
      expect(() => decode({ ...base, signature, ...mode })).toThrowError(
        expect.objectContaining({ code: 'channel_event_unauthorized' })
      );
    }
  );
  it('returns the original plaintext URL challenge only after the three-field signature verifies', () => {
    expect(verifyWechatEvent(credentials, { ...base, signature, echostr: ' challenge ' })).toEqual({
      echo: ' challenge ',
      ok: true
    });
    expect(verifyWechatEvent(credentials, { ...base, echostr: 'challenge' })).toEqual({
      echo: '',
      ok: false
    });
    expect(
      verifyWechatEvent(
        { ...credentials, token: '' },
        { ...base, signature: hash('', base.timestamp, base.nonce), echostr: 'challenge' }
      )
    ).toEqual({ echo: '', ok: false });
  });
});
