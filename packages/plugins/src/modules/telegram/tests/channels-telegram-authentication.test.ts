import { createServer } from 'node:http';
import type { ChannelCredentialsView, ChannelEventHeaders } from '@keeco/channels';
import { describe, expect, it } from 'vitest';
import {
  createTelegramChannelAdapter,
  decodeTelegramEvent
} from '@keeco/plugins/connections/channels/telegram';

const botToken = '12345:isolated-bot-token';
const webhookSecret = 'independent_Webhook-secret_09';
const body = (text = 'hello') =>
  Buffer.from(
    JSON.stringify({
      update_id: 42,
      message: { from: { id: 7, is_bot: false }, chat: { id: 7, type: 'private' }, text }
    })
  );
const headers = (signature: string = webhookSecret): ChannelEventHeaders => ({
  timestamp: '',
  nonce: '',
  signature,
  query: {}
});
function fixture(initialSecret: string | undefined = webhookSecret) {
  let secret: string | undefined = initialSecret;
  const view = (): ChannelCredentialsView => ({
    tenantId: 'isolated-owner',
    provider: 'telegram',
    appId: botToken,
    appSecret: '',
    verificationToken: secret as string,
    encryptKey: '',
    botOpenId: '',
    groupMentions: false,
    timestampWindowSec: 0,
    agentId: 0
  });
  const credentials = {
    async resolve() {
      return view();
    }
  };
  const adapter = createTelegramChannelAdapter({ credentials });
  if (!adapter.decoder) throw new Error('Expected Telegram callback decoder');
  const decoder = adapter.decoder;
  return {
    adapter,
    credentials,
    rotate(value: string | undefined) {
      secret = value;
    },
    decode(inputHeaders: ChannelEventHeaders = headers(), inputBody = body()) {
      return decoder.decode('isolated.example', inputHeaders, inputBody);
    }
  };
}

describe('Telegram callback secret authentication', () => {
  it.each(['A', webhookSecret, 'Az09_-'.repeat(42) + 'Az09'])(
    'accepts the exact configured independent secret (%s)',
    async (secret) => {
      const f = fixture(secret);
      expect((await f.decode(headers(secret))).message).toEqual({
        provider: 'telegram',
        accountId: 'telegram-bot:12345',
        providerTenantId: 'telegram',
        providerEventId: '42',
        providerConversation: '7',
        providerUserId: '7',
        text: 'hello'
      });
    }
  );

  it('authenticates before admitting a binding command', async () => {
    const f = fixture();
    expect((await f.decode(headers(), body('/start a1b2c3'))).binding).toMatchObject({
      providerUserId: '7',
      providerTenantId: 'telegram',
      code: 'a1b2c3'
    });
  });

  it.each([
    '',
    undefined,
    ' ',
    ' trailing',
    'trailing ',
    'trailing\n',
    'trailing\r\n',
    'line\nbreak',
    'line\rbreak',
    'invalid.secret',
    'invalid:secret',
    '界',
    'a'.repeat(257)
  ])('rejects missing or invalid configured secrets before JSON parsing: %j', async (secret) => {
    const f = fixture();
    f.rotate(secret);
    for (const inputBody of [body('/start a1b2c3'), Buffer.from('not-json')]) {
      await expect(f.decode(headers(secret ?? ''), inputBody)).rejects.toMatchObject({
        code: 'channel_event_credentials'
      });
    }
  });

  it.each([
    '',
    undefined,
    'wrong-secret',
    'X'.repeat(webhookSecret.length),
    '界'.repeat(webhookSecret.length),
    botToken,
    ` ${webhookSecret}`,
    `${webhookSecret} `,
    webhookSecret.toUpperCase()
  ])(
    'rejects missing or mismatched header secrets before JSON or binding normalization: %j',
    async (offered) => {
      const f = fixture();
      for (const inputBody of [body('/start a1b2c3'), Buffer.from('not-json')]) {
        await expect(
          f.decode({ ...headers(''), signature: offered as string }, inputBody)
        ).rejects.toMatchObject({
          code: 'channel_event_unauthorized'
        });
      }
    }
  );

  it('does not accept query or body secret values in place of the header', async () => {
    const f = fixture();
    await expect(
      f.decode(
        {
          ...headers(''),
          query: {
            signature: webhookSecret,
            secret_token: webhookSecret,
            'X-Telegram-Bot-Api-Secret-Token': webhookSecret
          }
        },
        Buffer.from(
          JSON.stringify({
            update_id: 42,
            secret_token: webhookSecret,
            signature: webhookSecret,
            message: {
              from: { id: 7, is_bot: false },
              chat: { id: 7, type: 'private' },
              text: '/start a1b2c3'
            }
          })
        )
      )
    ).rejects.toMatchObject({ code: 'channel_event_unauthorized' });
  });

  it('reads the current configured secret for every callback and rejects the old value after rotation', async () => {
    const f = fixture();
    expect((await f.decode()).message?.text).toBe('hello');
    f.rotate('rotated_independent_secret');
    await expect(f.decode()).rejects.toMatchObject({ code: 'channel_event_unauthorized' });
    expect((await f.decode(headers('rotated_independent_secret'))).message?.text).toBe('hello');
    f.rotate('');
    await expect(f.decode(headers('rotated_independent_secret'))).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
  });

  it('does not disclose the configured or offered secret in its authentication error', async () => {
    const f = fixture();
    const offered = 'private_offered_secret';
    const error = await f.decode(headers(offered)).catch((value: unknown) => value);
    expect(error).toMatchObject({ code: 'channel_event_unauthorized' });
    expect(String(error)).not.toContain(webhookSecret);
    expect(String(error)).not.toContain(offered);
    expect(String(error)).not.toContain(botToken);
  });

  it('retains the separate normalizer for already authenticated updates', () => {
    expect(decodeTelegramEvent(botToken, body('/start a1b2c3')).binding).toMatchObject({
      providerUserId: '7',
      code: 'a1b2c3'
    });
  });

  it('keeps bot-token-only sending available through the original adapter and loopback HTTP', async () => {
    const requests: { path: string; payload: unknown }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        requests.push({
          path: new URL(request.url!, 'http://127.0.0.1').pathname,
          payload: JSON.parse(Buffer.concat(chunks).toString('utf8'))
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback address');
      const f = fixture('');
      const adapter = createTelegramChannelAdapter({
        credentials: f.credentials,
        apiBase: `http://127.0.0.1:${address.port}`
      });
      if (!adapter.sender) throw new Error('Expected sender');
      await adapter.sender.send({
        tenantId: 'isolated-owner',
        provider: 'telegram',
        accountId: 'telegram-bot:12345',
        providerConversation: '7',
        text: 'isolated delivery'
      });
      expect(requests).toEqual([
        {
          path: `/bot${botToken}/sendMessage`,
          payload: { chat_id: '7', text: 'isolated delivery' }
        }
      ]);
      await expect(f.decode(headers(''))).rejects.toMatchObject({
        code: 'channel_event_credentials'
      });
      expect(requests).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});
