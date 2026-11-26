import { describe, expect, it } from 'vitest';
import {
  decodeTelegramEvent,
  parseTelegramUpdate
} from '@keeco/plugins/connections/channels/telegram';

const document =
  '{"update_id":42,"message":{"from":{"id":7,"is_bot":false},"chat":{"id":7,"type":"private"},"text":"hello"}}';
const fields = [
  ['update', '"update_id":42', '"update_id":'],
  ['user', '"from":{"id":7', '"from":{"id":'],
  ['chat', '"chat":{"id":7', '"chat":{"id":']
] as const;

describe('Telegram external identity number integrity', () => {
  it.each(
    fields.flatMap(([name, before, prefix]) =>
      ['1.25', '9007199254740993', '-9007199254740993', '1e80'].map((number) => ({
        name,
        number,
        raw: document.replace(before, `${prefix}${number}`)
      }))
    )
  )(
    'rejects $name=$number instead of emitting a rounded or fractional external identity',
    ({ raw }) => {
      expect(() => parseTelegramUpdate(Buffer.from(raw))).toThrowError(
        expect.objectContaining({ code: 'channel_invalid' })
      );
      expect(() => decodeTelegramEvent('12345:isolated-bot-token', Buffer.from(raw))).toThrowError(
        expect.objectContaining({ code: 'channel_invalid' })
      );
    }
  );

  it('does not invent event id zero when an actual message lacks update_id', () => {
    expect(() =>
      decodeTelegramEvent(
        '12345:isolated-bot-token',
        Buffer.from(document.replace('"update_id":42,', ''))
      )
    ).toThrowError(expect.objectContaining({ code: 'channel_invalid' }));
  });

  it('preserves exact 52-bit user and chat IDs and the original update ID', () => {
    const id = 2 ** 52 - 1;
    const raw = document
      .replace('"from":{"id":7', `"from":{"id":${id}`)
      .replace('"chat":{"id":7', `"chat":{"id":${id}`);
    expect(decodeTelegramEvent('12345:isolated-bot-token', Buffer.from(raw)).message).toMatchObject(
      {
        providerEventId: '42',
        providerUserId: String(id),
        providerConversation: String(id)
      }
    );
  });

  it('preserves valid negative group chat IDs and the existing binding outcome', () => {
    const id = -(2 ** 52 - 1);
    const raw = document
      .replace('"chat":{"id":7,"type":"private"', `"chat":{"id":${id},"type":"supergroup"`)
      .replace('hello', '/start abcd');
    expect(decodeTelegramEvent('12345:isolated-bot-token', Buffer.from(raw)).binding).toMatchObject(
      {
        providerUserId: '7',
        providerConversation: String(id),
        code: 'abcd'
      }
    );
  });

  it('retains ignored empty updates without producing a routable event', () => {
    expect(decodeTelegramEvent('12345:isolated-bot-token', Buffer.from('{}'))).toEqual({
      ignored: 'unsupported_update'
    });
  });
});
