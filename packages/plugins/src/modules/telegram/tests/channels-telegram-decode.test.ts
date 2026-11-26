import { describe, expect, it } from 'vitest';
import { ChannelError } from '@keeco/channels';
import {
  decodeTelegramEvent,
  parseTelegramUpdate
} from '@keeco/plugins/connections/channels/telegram';

/**
 * P19 batch 39: the telegram adapter is a fidelity port of the legacy Go
 * plugin (`plugins/builtin/channel/telegram`). Golden vectors are ported from
 * main_test.go (private text message, binding command) plus the legacy
 * branches: bot senders / missing parts → unsupported_update, group chats →
 * group_requires_mention (binding check runs FIRST, so a binding code works
 * in groups), empty text → empty_message, non-JSON bodies → invalid.
 */

const BOT_TOKEN = '12345:isolated-bot-token';

function updateBody(
  update: Record<string, unknown>,
  message: Record<string, unknown> | null | undefined = undefined
): Buffer {
  const document: Record<string, unknown> = { update_id: 42, ...update };
  if (message !== undefined) document['message'] = message;
  return Buffer.from(JSON.stringify(document), 'utf8');
}

const PRIVATE_TEXT = {
  message_id: 1,
  from: { id: 7, is_bot: false, username: 'alice' },
  chat: { id: 7, type: 'private' },
  text: 'hello'
};

describe('telegram decode — legacy fidelity', () => {
  it('decodes a private text message exactly as the legacy golden vector', () => {
    const outcome = decodeTelegramEvent(BOT_TOKEN, updateBody({ update_id: 42 }, PRIVATE_TEXT));
    expect(outcome).toEqual({
      message: {
        provider: 'telegram',
        accountId: 'telegram-bot:12345',
        providerTenantId: 'telegram',
        providerEventId: '42',
        providerConversation: '7',
        providerUserId: '7',
        text: 'hello'
      }
    });
  });

  it('detects the /start binding command exactly as the legacy golden vector', () => {
    const outcome = decodeTelegramEvent(
      BOT_TOKEN,
      updateBody(
        { update_id: 9 },
        {
          message_id: 2,
          from: { id: 7, is_bot: false },
          chat: { id: 7, type: 'private' },
          text: '/start abcd'
        }
      )
    );
    expect(outcome).toEqual({
      binding: {
        providerUserId: '7',
        providerTenantId: 'telegram',
        code: 'abcd',
        acknowledgeText: '绑定成功，现在可以直接发消息与我对话了。',
        providerConversation: '7'
      }
    });
  });

  it('detects a binding code in a group chat (binding precedes the group policy)', () => {
    const outcome = decodeTelegramEvent(
      BOT_TOKEN,
      updateBody(
        { update_id: 10 },
        {
          message_id: 3,
          from: { id: 8, is_bot: false },
          chat: { id: -100, type: 'supergroup' },
          text: '/start@SomeBot a1B2c3'
        }
      )
    );
    expect(outcome).toEqual({
      binding: {
        providerUserId: '8',
        providerTenantId: 'telegram',
        code: 'a1B2c3',
        acknowledgeText: '绑定成功，现在可以直接发消息与我对话了。',
        providerConversation: '-100'
      }
    });
  });

  it('treats a near-miss binding code as ordinary text', () => {
    const outcome = decodeTelegramEvent(
      BOT_TOKEN,
      updateBody({ update_id: 11 }, { ...PRIVATE_TEXT, text: '/start abc' })
    );
    expect(outcome['message']?.text).toBe('/start abc');
  });

  it('ignores bot senders as unsupported_update', () => {
    const outcome = decodeTelegramEvent(
      BOT_TOKEN,
      updateBody({ update_id: 12 }, { ...PRIVATE_TEXT, from: { id: 99, is_bot: true } })
    );
    expect(outcome).toEqual({ ignored: 'unsupported_update' });
  });

  it('ignores group chats without a binding code as group_requires_mention', () => {
    const outcome = decodeTelegramEvent(
      BOT_TOKEN,
      updateBody({ update_id: 13 }, { ...PRIVATE_TEXT, chat: { id: -100, type: 'group' } })
    );
    expect(outcome).toEqual({ ignored: 'group_requires_mention' });
  });

  it('ignores empty text in private chats as empty_message', () => {
    const outcome = decodeTelegramEvent(
      BOT_TOKEN,
      updateBody({ update_id: 14 }, { ...PRIVATE_TEXT, text: '   ' })
    );
    expect(outcome).toEqual({ ignored: 'empty_message' });
  });

  it('ignores updates without message, from, or chat as unsupported_update', () => {
    expect(decodeTelegramEvent(BOT_TOKEN, updateBody({ update_id: 1 }, null))).toEqual({
      ignored: 'unsupported_update'
    });
    expect(
      decodeTelegramEvent(
        BOT_TOKEN,
        updateBody({ update_id: 1 }, { ...PRIVATE_TEXT, from: undefined })
      )
    ).toEqual({ ignored: 'unsupported_update' });
    expect(
      decodeTelegramEvent(
        BOT_TOKEN,
        updateBody({ update_id: 1 }, { ...PRIVATE_TEXT, chat: undefined })
      )
    ).toEqual({ ignored: 'unsupported_update' });
  });

  it('treats a JSON null document as the zero struct (ignored unsupported_update)', () => {
    expect(parseTelegramUpdate(Buffer.from('null', 'utf8'))).toEqual({
      updateId: 0,
      message: null
    });
    expect(decodeTelegramEvent(BOT_TOKEN, Buffer.from('null', 'utf8'))).toEqual({
      ignored: 'unsupported_update'
    });
  });

  it('rejects non-JSON bodies and non-object documents', () => {
    for (const body of ['<not json>', '42', '"text"', '[1,2]']) {
      expect(() => decodeTelegramEvent(BOT_TOKEN, Buffer.from(body, 'utf8'))).toThrow(ChannelError);
    }
    expect(() => decodeTelegramEvent(BOT_TOKEN, Buffer.from('{"update_id":"x"}', 'utf8'))).toThrow(
      ChannelError
    );
  });

  it('trims the account token and the message text', () => {
    const outcome = decodeTelegramEvent(
      '  12345:isolated-bot-token  ',
      updateBody({ update_id: 20 }, { ...PRIVATE_TEXT, text: '  padded  ' })
    );
    expect(outcome['message']?.accountId).toBe('telegram-bot:12345');
    expect(outcome['message']?.text).toBe('padded');
  });
});
