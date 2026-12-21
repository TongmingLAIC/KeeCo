import { createCipheriv, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ChannelError, type ChannelEventHeaders } from '@keeco/channels';
import { decodeFeishuEvent } from '@keeco/plugins/feishu/channels';

const NO_HEADERS: ChannelEventHeaders = {
  timestamp: '',
  nonce: '',
  signature: '',
  query: {}
};

function headers(timestamp: string, nonce: string, signature: string): ChannelEventHeaders {
  return { timestamp, nonce, signature, query: {} };
}

/** Legacy encryptForTest: AES-256-CBC, fixed iv, PKCS#7, base64(iv+ciphertext). */
function encryptForTest(plaintext: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const data = Buffer.from(plaintext, 'utf8');
  const padding = 16 - (data.length % 16);
  const padded = Buffer.concat([data, Buffer.alloc(padding, padding)]);
  const iv = Buffer.from('0123456789abcdef', 'utf8');
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  // This independent sender pads explicitly exactly once, as the platform does.
  cipher.setAutoPadding(false);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()]);
  return Buffer.concat([iv, ciphertext]).toString('base64');
}

function signedHeaders(timestamp: string, nonce: string, encryptKey: string, body: string) {
  const digest = createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${body}`, 'utf8')
    .digest('hex');
  return headers(timestamp, nonce, digest);
}

const NOW = new Date(1_800_000_000 * 1000);

function feishuTextEvent(eventID: string, chatType: string, messageType: string): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: eventID,
      event_type: 'im.message.receive_v1',
      tenant_key: 'tenant-key',
      app_id: 'cli-app',
      token: 'verify-token'
    },
    event: {
      sender: { sender_id: { open_id: 'open-id' }, sender_type: 'user', tenant_key: 'tenant-key' },
      message: {
        chat_id: 'chat-id',
        chat_type: chatType,
        message_type: messageType,
        content: JSON.stringify({ text: 'hello' })
      }
    }
  });
}

function feishuGroupMentionEvent(text: string, mentionKey: string, mentionOpenID: string): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: 'evt-group',
      event_type: 'im.message.receive_v1',
      tenant_key: 'tenant-key',
      app_id: 'cli-app',
      token: 'verify-token'
    },
    event: {
      sender: { sender_id: { open_id: 'open-id' }, sender_type: 'user', tenant_key: 'tenant-key' },
      message: {
        chat_id: 'group-chat',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text }),
        mentions: [{ key: mentionKey, name: 'assistant', id: { open_id: mentionOpenID } }]
      }
    }
  });
}

function codeOf(error: unknown): string {
  expect(error).toBeInstanceOf(ChannelError);
  return (error as ChannelError).code;
}

describe('decodeFeishuEvent', () => {
  describe('private knowledge actions', () => {
    const creds = {
      appId: 'cli-app',
      verificationToken: 'verify-token',
      encryptKey: 'isolated-key',
      botOpenId: 'ou_bot',
      groupMentions: true,
      timestampWindowSec: 0
    };
    function decode(envelope: unknown, age = 0, encrypted = true) {
      const plaintext = JSON.stringify(envelope);
      const body = encrypted
        ? JSON.stringify({ encrypt: encryptForTest(plaintext, creds.encryptKey) })
        : plaintext;
      const timestamp = String(NOW.getTime() / 1000 - age);
      const signed = encrypted
        ? signedHeaders(timestamp, 'isolated', creds.encryptKey, body)
        : NO_HEADERS;
      return decodeFeishuEvent(
        { ...creds, encryptKey: encrypted ? creds.encryptKey : '' },
        signed,
        Buffer.from(body),
        NOW
      );
    }
    const message = (text: string) => {
      const envelope = JSON.parse(feishuTextEvent('evt-kb', 'p2p', 'text'));
      envelope.event.sender.sender_id.open_id = 'ou_user';
      Object.assign(envelope.event.message, {
        message_id: 'om_message',
        create_time: String(NOW.getTime()),
        chat_id: 'oc_chat',
        content: JSON.stringify({ text })
      });
      return envelope;
    };

    it.each([
      ['/kb', 'knowledge.help', ''],
      ['/kb on 私人 资料', 'knowledge.on', '私人 资料'],
      ['/kb off', 'knowledge.off', ''],
      ['/kb save 第一段\n第二段', 'knowledge.save', '第一段\n第二段'],
      ['#入库 记录', 'knowledge.save', '记录'],
      ['#入库', 'knowledge.help', '']
    ])('isolates %s from conversational admission', (text, action, value) => {
      expect(decode(message(text))).toEqual({
        interaction: {
          action,
          value,
          accountId: 'cli-app',
          providerTenantId: 'tenant-key',
          providerUserId: 'ou_user',
          providerConversation: 'oc_chat',
          providerEventId: 'om_message',
          messageId: 'om_message',
          occurredAt: NOW.getTime()
        }
      });
    });

    it('refuses unsigned, stale, external, group, mention and post commands', () => {
      const command = message('#入库 记录');
      const refused = { ignored: 'unsupported_knowledge_command' };
      expect(decode(command, 0, false)).toEqual(refused);
      expect(decode(command, 301)).toEqual(refused);
      command.event.message.create_time = String(NOW.getTime() - 301000);
      expect(decode(command)).toEqual(refused);
      const external = message('/kb on 资料');
      external.event.sender.tenant_key = 'external';
      expect(decode(external)).toEqual({ ignored: 'external_sender' });
      const mentioned = message('/kb save @_user_1');
      mentioned.event.message.mentions = [
        { key: '@_user_1', name: 'bot', id: { open_id: 'ou_bot' } }
      ];
      expect(decode(mentioned)).toEqual(refused);
      mentioned.event.message.chat_type = 'group';
      expect(decode(mentioned)).toEqual(refused);
      const post = message('');
      Object.assign(post.event.message, {
        message_type: 'post',
        content: JSON.stringify({ content: [[{ tag: 'text', text: '/kb on 资料' }]] })
      });
      expect(decode(post)).toEqual(refused);
      expect(decode(message('普通对话 #入库'))).toMatchObject({
        message: { text: '普通对话 #入库' }
      });
    });

    it('accepts only the fixed button schema with a signed same-tenant operator and message context', () => {
      const request = '0192c1a3-b101-7292-b94d-cb88511c3115';
      const envelope = {
        schema: '2.0',
        header: { ...message('').header, event_type: 'card.action.trigger' },
        event: {
          operator: { open_id: 'ou_user', tenant_key: 'tenant-key' },
          action: { tag: 'button', value: { action: 'keeco.knowledge.confirm', request } },
          context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' }
        }
      };
      expect(decode(envelope)).toMatchObject({
        interaction: { action: 'knowledge.confirm', value: request, messageId: 'om_card' }
      });
      const refused = { ignored: 'unsupported_card_action' };
      expect(decode(envelope, 0, false)).toEqual(refused);
      expect(decode(envelope, 301)).toEqual(refused);
      for (const event of [
        { operator: { open_id: 'ou_user', tenant_key: 'external' } },
        { context: { open_chat_id: 'oc_chat' } },
        { action: { tag: 'button', value: { action: 'agent.run', request } } },
        { action: { tag: 'button', value: { ...envelope.event.action.value, baseId: 'other' } } }
      ])
        expect(decode({ ...envelope, event: { ...envelope.event, ...event } })).toEqual(refused);
    });
  });

  it.each([undefined, null, '', '   '])(
    'rejects a missing or empty event app identity instead of adopting the configured app (%s)',
    (appId) => {
      for (const encrypted of [false, true]) {
        const creds = {
          appId: 'cli-app',
          verificationToken: 'verify-token',
          encryptKey: encrypted ? 'isolated-encrypt-key' : '',
          botOpenId: '',
          groupMentions: false,
          timestampWindowSec: 300
        };
        const event = JSON.parse(feishuTextEvent('evt-no-app', 'p2p', 'text'));
        event.header.app_id = appId;
        const plaintext = JSON.stringify(event);
        const body = encrypted
          ? JSON.stringify({ encrypt: encryptForTest(plaintext, creds.encryptKey) })
          : plaintext;
        const timestamp = String(NOW.getTime() / 1000);
        const eventHeaders = encrypted
          ? signedHeaders(timestamp, 'nonce-missing-app', creds.encryptKey, body)
          : NO_HEADERS;
        expect(
          codeOf(capture(() => decodeFeishuEvent(creds, eventHeaders, Buffer.from(body), NOW)))
        ).toBe('channel_event_unauthorized');
      }
    }
  );
  it('echoes the url_verification challenge and enforces the token', () => {
    const body = JSON.stringify({ challenge: 'c-1', token: 'tok', type: 'url_verification' });
    const outcome = decodeFeishuEvent(
      {
        appId: '',
        verificationToken: 'tok',
        encryptKey: '',
        botOpenId: '',
        groupMentions: false,
        timestampWindowSec: 0
      },
      NO_HEADERS,
      Buffer.from(body, 'utf8'),
      NOW
    );
    expect(outcome).toEqual({ challenge: 'c-1' });
    expect(
      codeOf(
        capture(() =>
          decodeFeishuEvent(
            {
              appId: '',
              verificationToken: 'tok',
              encryptKey: '',
              botOpenId: '',
              groupMentions: false,
              timestampWindowSec: 0
            },
            NO_HEADERS,
            Buffer.from(
              JSON.stringify({ challenge: 'c-1', token: 'wrong', type: 'url_verification' }),
              'utf8'
            ),
            NOW
          )
        )
      )
    ).toBe('channel_event_unauthorized');
  });

  it('rejects a challenge carried on a non-verification event type', () => {
    expect(
      codeOf(
        capture(() =>
          decodeFeishuEvent(
            {
              appId: '',
              verificationToken: '',
              encryptKey: '',
              botOpenId: '',
              groupMentions: false,
              timestampWindowSec: 0
            },
            NO_HEADERS,
            Buffer.from(
              JSON.stringify({ challenge: 'c-1', type: 'im.message.receive_v1' }),
              'utf8'
            ),
            NOW
          )
        )
      )
    ).toBe('channel_invalid');
  });

  it('normalizes p2p text and ignores unsupported shapes', () => {
    const creds = {
      appId: 'cli-app',
      verificationToken: 'verify-token',
      encryptKey: '',
      botOpenId: '',
      groupMentions: false,
      timestampWindowSec: 0
    };
    const p2p = decodeFeishuEvent(
      creds,
      NO_HEADERS,
      Buffer.from(feishuTextEvent('evt-1', 'p2p', 'text'), 'utf8'),
      NOW
    );
    expect(p2p.message?.text).toBe('hello');
    expect(p2p.message?.providerEventId).toBe('evt-1');
    expect(p2p.message?.providerUserId).toBe('open-id');
    // Legacy authority: AccountID is the APP id, never the sender open id.
    expect(p2p.message?.accountId).toBe('cli-app');
    expect(p2p.message?.providerTenantId).toBe('tenant-key');
    const group = decodeFeishuEvent(
      creds,
      NO_HEADERS,
      Buffer.from(feishuTextEvent('evt-2', 'group', 'text'), 'utf8'),
      NOW
    );
    expect(group).toEqual({ ignored: 'group_chat_not_enabled' });
    const nonText = decodeFeishuEvent(
      creds,
      NO_HEADERS,
      Buffer.from(feishuTextEvent('evt-3', 'p2p', 'image'), 'utf8'),
      NOW
    );
    expect(nonText).toEqual({ ignored: 'unsupported_message_type' });
    const nonUser = feishuTextEvent('evt-4', 'p2p', 'text').replace(
      '"sender_type":"user"',
      '"sender_type":"app"'
    );
    expect(decodeFeishuEvent(creds, NO_HEADERS, Buffer.from(nonUser, 'utf8'), NOW)).toEqual({
      ignored: 'unsupported_sender'
    });
  });

  it('admits only bot mentions in group chats and strips the mention key', () => {
    const creds = {
      appId: 'cli-app',
      verificationToken: 'verify-token',
      encryptKey: '',
      botOpenId: 'ou-bot',
      groupMentions: true,
      timestampWindowSec: 0
    };
    const mentioned = decodeFeishuEvent(
      creds,
      NO_HEADERS,
      Buffer.from(feishuGroupMentionEvent('@_user_1 帮我查一下', '@_user_1', 'ou-bot'), 'utf8'),
      NOW
    );
    expect(mentioned.message?.text).toBe('帮我查一下');
    const external = JSON.parse(
      feishuGroupMentionEvent('@_user_1 帮我查一下', '@_user_1', 'ou-bot')
    );
    external.event.sender.tenant_key = 'other-tenant';
    expect(
      decodeFeishuEvent(creds, NO_HEADERS, Buffer.from(JSON.stringify(external)), NOW)
    ).toEqual({ ignored: 'external_sender' });
    const other = decodeFeishuEvent(
      creds,
      NO_HEADERS,
      Buffer.from(feishuGroupMentionEvent('@_user_2 中午吃什么', '@_user_2', 'ou-human'), 'utf8'),
      NOW
    );
    expect(other).toEqual({ ignored: 'bot_not_mentioned' });
    const noBot = decodeFeishuEvent(
      {
        appId: 'cli-app',
        verificationToken: 'verify-token',
        encryptKey: '',
        botOpenId: '',
        groupMentions: true,
        timestampWindowSec: 0
      },
      NO_HEADERS,
      Buffer.from(feishuGroupMentionEvent('@_user_1 hello', '@_user_1', 'ou-bot'), 'utf8'),
      NOW
    );
    expect(noBot).toEqual({ ignored: 'bot_identity_unavailable' });
  });

  describe('message delivery', () => {
    const credentials = {
      appId: 'cli-app',
      verificationToken: 'verify-token',
      encryptKey: '',
      botOpenId: 'ou-bot',
      groupMentions: true,
      timestampWindowSec: 300
    };

    function decode(
      content: unknown,
      options: { group?: boolean; eventId?: string; type?: string; mentions?: unknown[] } = {}
    ) {
      const body = JSON.parse(
        options.group
          ? feishuGroupMentionEvent('', '@_user_1', 'ou-bot')
          : feishuTextEvent('evt-message', 'p2p', 'post')
      );
      body.header.event_id = options.eventId ?? body.header.event_id;
      body.event.message.message_type = options.type ?? 'post';
      if (options.mentions) body.event.message.mentions = options.mentions;
      body.event.message.message_id = 'om_123';
      body.event.message.content = JSON.stringify(content);
      return decodeFeishuEvent(credentials, NO_HEADERS, Buffer.from(JSON.stringify(body)), NOW);
    }

    it('uses the same admission key for a message pushed under different event IDs', () => {
      const text = { text: '准备周报' };
      for (const eventId of ['evt-1', 'evt-2']) {
        expect(decode(text, { type: 'text', eventId }).message?.providerEventId).toBe('om_123');
      }
      expect(codeOf(capture(() => decode(text, { type: 'text', eventId: '' })))).toBe(
        'channel_invalid'
      );
    });

    it('keeps the title, links, paragraphs and code without duplicating Markdown or exposing media keys', () => {
      const post = {
        title: '周报',
        content: [
          [
            { tag: 'text', text: '参考' },
            { tag: 'a', text: '文档', href: 'https://example.org/' }
          ],
          [{ tag: 'code_block', language: 'SQL', text: 'SELECT 1' }],
          [{ tag: 'img', image_key: 'img_123' }]
        ],
        content_v2: [[{ tag: 'md', text: '参考文档' }]]
      };
      expect(decode(post).message).toMatchObject({
        text: '周报\n参考[文档](https://example.org/)\n```SQL\nSELECT 1\n```\n[图片未读取]',
        accountId: 'cli-app',
        providerUserId: 'open-id'
      });
    });

    it('keeps display names in text and posts without exposing IDs or trusting an ambiguous bot mention', () => {
      const bot = { key: '@_user_1', id: { open_id: 'ou-bot' }, name: '助理' };
      const user = { key: '@_user_10', id: { open_id: 'ou-private' }, name: '李明' };
      const options = { group: true, mentions: [bot, user] };
      expect(
        decode({ text: '@_user_1 请联系@_user_10' }, { ...options, type: 'text' }).message?.text
      ).toBe('请联系@李明');
      expect(
        decode(
          {
            content: [
              [
                { tag: 'at', user_id: bot.key },
                { tag: 'text', text: '请联系', style: ['bold'] },
                { tag: 'at', user_id: user.key },
                { tag: 'emotion', emoji_type: 'SMILE' }
              ],
              [{ tag: 'hr' }],
              [{ tag: 'media', file_key: 'private' }]
            ]
          },
          options
        ).message?.text
      ).toBe('**请联系**@李明[SMILE]\n---\n[视频未读取]');
      expect(
        codeOf(
          capture(() =>
            decode(
              { text: bot.key },
              {
                type: 'text',
                group: true,
                mentions: [bot, { ...user, key: bot.key }]
              }
            )
          )
        )
      ).toBe('channel_invalid');
    });

    it('never submits file metadata or media-only posts as commands', () => {
      for (const type of ['file', 'image', 'media', 'audio', 'folder']) {
        expect(decode({ file_name: '/run injected', file_key: 'private' }, { type })).toEqual({
          ignored: 'unsupported_message_type'
        });
      }
      const image = { tag: 'img', image_key: '/run injected' };
      expect(decode({ content: [[image]] })).toEqual({ ignored: 'empty_message' });
      const markdown = { tag: 'md', text: '![image](img_v2_private)' };
      expect(decode({ content_v2: [[markdown]] })).toEqual({ ignored: 'empty_message' });
      expect(
        decode({ content: [], content_v2: [[{ tag: 'md', text: '正文' }], [markdown]] }).message
          ?.text
      ).toBe('正文\n[图片未读取]');
    });

    it('requires a matching at node for a group post and strips only the addressed bot', () => {
      const ask = { tag: 'text', text: '请联系' };
      const human = { tag: 'at', user_id: '@_user_10' };
      const bot = { tag: 'at', user_id: '@_user_1' };
      const options = { group: true };
      expect(decode({ content: [[bot, ask, human]] }, options).message?.text).toBe(
        '请联系@_user_10'
      );
      expect(
        decode({ content: [[{ tag: 'text', text: '@_user_1' }, ask, human]] }, options)
      ).toEqual({ ignored: 'bot_not_mentioned' });
      expect(decode({ text: '@_user_10 请处理' }, { ...options, type: 'text' })).toEqual({
        ignored: 'bot_not_mentioned'
      });
      expect(
        decode({ content: [[bot], [{ tag: 'media', file_key: 'file_123' }]] }, options)
      ).toEqual({ ignored: 'empty_message' });
      expect(codeOf(capture(() => decode({ content: [null] })))).toBe('channel_invalid');
    });
  });

  it('rejects schema 1.0 and a mismatched app id', () => {
    const creds = {
      appId: 'cli-app',
      verificationToken: 'verify-token',
      encryptKey: '',
      botOpenId: '',
      groupMentions: false,
      timestampWindowSec: 0
    };
    const v1 = feishuTextEvent('evt-v1', 'p2p', 'text').replace('"schema":"2.0"', '"schema":"1.0"');
    expect(
      codeOf(capture(() => decodeFeishuEvent(creds, NO_HEADERS, Buffer.from(v1, 'utf8'), NOW)))
    ).toBe('channel_invalid');
    const mismatch = feishuTextEvent('evt-app', 'p2p', 'text').replace(
      '"app_id":"cli-app"',
      '"app_id":"other"'
    );
    expect(
      codeOf(
        capture(() => decodeFeishuEvent(creds, NO_HEADERS, Buffer.from(mismatch, 'utf8'), NOW))
      )
    ).toBe('channel_event_unauthorized');
  });

  it('decrypts encrypted callbacks, rejects bad signatures and stale timestamps', () => {
    const creds = {
      appId: 'cli-app',
      verificationToken: 'verify-token',
      encryptKey: 'encrypt-key',
      botOpenId: '',
      groupMentions: false,
      timestampWindowSec: 300
    };
    const inner = feishuTextEvent('evt-encrypted', 'p2p', 'text');
    const body = JSON.stringify({ encrypt: encryptForTest(inner, creds.encryptKey) });
    const fresh = '1800000000';
    const outcome = decodeFeishuEvent(
      creds,
      signedHeaders(fresh, 'nonce-1', creds.encryptKey, body),
      Buffer.from(body, 'utf8'),
      NOW
    );
    expect(outcome.message?.providerEventId).toBe('evt-encrypted');
    expect(
      codeOf(
        capture(() =>
          decodeFeishuEvent(creds, headers(fresh, 'nonce-1', 'bad'), Buffer.from(body, 'utf8'), NOW)
        )
      )
    ).toBe('channel_event_unauthorized');
    const stale = '1799999699'; // now - 5 minutes - 1 second
    expect(
      codeOf(
        capture(() =>
          decodeFeishuEvent(
            creds,
            signedHeaders(stale, 'nonce-1', creds.encryptKey, body),
            Buffer.from(body, 'utf8'),
            NOW
          )
        )
      )
    ).toBe('channel_event_unauthorized');
  });

  it('rejects empty bodies and non-JSON payloads as invalid', () => {
    const creds = {
      appId: '',
      verificationToken: 'tok',
      encryptKey: '',
      botOpenId: '',
      groupMentions: false,
      timestampWindowSec: 0
    };
    expect(codeOf(capture(() => decodeFeishuEvent(creds, NO_HEADERS, Buffer.alloc(0), NOW)))).toBe(
      'channel_invalid'
    );
    expect(
      codeOf(
        capture(() => decodeFeishuEvent(creds, NO_HEADERS, Buffer.from('not-json', 'utf8'), NOW))
      )
    ).toBe('channel_invalid');
  });

  it('rejects a Unicode token with equal character length as unauthorized without a byte-length exception', () => {
    const creds = {
      appId: '',
      verificationToken: 'token',
      encryptKey: '',
      botOpenId: '',
      groupMentions: false,
      timestampWindowSec: 300
    };
    const body = Buffer.from(
      JSON.stringify({ type: 'url_verification', challenge: 'test', token: '汉汉汉汉汉' })
    );
    expect(codeOf(capture(() => decodeFeishuEvent(creds, NO_HEADERS, body, NOW)))).toBe(
      'channel_event_unauthorized'
    );
  });

  it.each(Array.from({ length: 16 }, (_, i) => i))(
    'preserves encrypted challenge bytes at block offset %i',
    (length) => {
      const creds = {
        appId: 'cli-app',
        verificationToken: 'verify-token',
        encryptKey: 'encrypt-key',
        botOpenId: '',
        groupMentions: false,
        timestampWindowSec: 300
      };
      const challenge = '汉字-' + 'x'.repeat(length);
      const inner = JSON.stringify({ type: 'url_verification', token: 'verify-token', challenge });
      const body = JSON.stringify({ encrypt: encryptForTest(inner, creds.encryptKey) });
      expect(
        decodeFeishuEvent(
          creds,
          signedHeaders('1800000000', 'nonce', creds.encryptKey, body),
          Buffer.from(body),
          NOW
        )
      ).toEqual({ challenge });
    }
  );
});

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

it('rejects invalid PKCS#7 even when the enclosing callback signature is valid', () => {
  const creds = {
    appId: 'cli-app',
    verificationToken: 'verify-token',
    encryptKey: 'encrypt-key',
    botOpenId: '',
    groupMentions: false,
    timestampWindowSec: 300
  };
  const iv = Buffer.from('0123456789abcdef');
  const cipher = createCipheriv(
    'aes-256-cbc',
    createHash('sha256').update(creds.encryptKey).digest(),
    iv
  );
  cipher.setAutoPadding(false);
  const invalidPadded = Buffer.alloc(16, 0); // PKCS#7 never permits padding length zero.
  const encrypted = Buffer.concat([iv, cipher.update(invalidPadded), cipher.final()]).toString(
    'base64'
  );
  const body = JSON.stringify({ encrypt: encrypted });
  expect(
    codeOf(
      capture(() =>
        decodeFeishuEvent(
          creds,
          signedHeaders('1800000000', 'nonce', creds.encryptKey, body),
          Buffer.from(body),
          NOW
        )
      )
    )
  ).toBe('channel_invalid');
});

it('rejects non-array or null-element mentions with channel_invalid instead of throwing TypeError', () => {
  const creds = {
    appId: 'cli-app',
    verificationToken: 'verify-token',
    encryptKey: '',
    botOpenId: 'ou-bot',
    groupMentions: true,
    timestampWindowSec: 0
  };
  for (const malformedMentions of [{}, 'not-an-array', [null]]) {
    const event = JSON.parse(feishuTextEvent('evt-bad-mentions', 'group', 'text'));
    event.event.message.mentions = malformedMentions;
    expect(
      codeOf(
        capture(() =>
          decodeFeishuEvent(creds, NO_HEADERS, Buffer.from(JSON.stringify(event), 'utf8'), NOW)
        )
      )
    ).toBe('channel_invalid');
  }
});

it('preserves message whitespace when a matching bot mention has an empty key', () => {
  const creds = {
    appId: 'cli-app',
    verificationToken: 'verify-token',
    encryptKey: '',
    botOpenId: 'ou-bot',
    groupMentions: true,
    timestampWindowSec: 0
  };
  const outcome = decodeFeishuEvent(
    creds,
    NO_HEADERS,
    Buffer.from(feishuGroupMentionEvent('hello world today', '', 'ou-bot'), 'utf8'),
    NOW
  );
  expect(outcome.message?.text).toBe('hello world today');
});

it('rejects non-integer timestamp headers with trailing characters', () => {
  const creds = {
    appId: 'cli-app',
    verificationToken: 'verify-token',
    encryptKey: 'encrypt-key',
    botOpenId: '',
    groupMentions: false,
    timestampWindowSec: 300
  };
  const inner = feishuTextEvent('evt-ts-garbage', 'p2p', 'text');
  const body = JSON.stringify({ encrypt: encryptForTest(inner, creds.encryptKey) });
  for (const badTimestamp of ['1800000000abc', '1800000000.5']) {
    expect(
      codeOf(
        capture(() =>
          decodeFeishuEvent(
            creds,
            signedHeaders(badTimestamp, 'nonce-1', creds.encryptKey, body),
            Buffer.from(body, 'utf8'),
            NOW
          )
        )
      )
    ).toBe('channel_event_unauthorized');
  }
});
