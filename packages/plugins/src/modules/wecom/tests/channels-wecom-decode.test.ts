import { describe, expect, it } from 'vitest';
import { ChannelError } from '@keeco/channels';
import {
  decodeWecomEvent,
  verifyWecomEvent,
  wecomDecrypt,
  wecomEncrypt,
  wecomSignature
} from '@keeco/plugins/connections/channels/wecom';

/**
 * P19 batch 36: fidelity port of the legacy Go
 * `plugins/builtin/channel/wecom` golden vectors (main_test.go) plus the
 * failure chain. decodeWecomEvent/verifyWecomEvent are the line-for-line
 * ports of handleDecode/handleVerify; these tests pin the exact legacy
 * behaviors (sorted-sha1 msg_signature, AES framing with CorpID trailer,
 * user:/chat: conversation derivation, decrypted echostr echo).
 */

// Legacy test vector: 43-char console key (decodes to 32 bytes with '=').
const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const CORP_ID = 'corp-1';
const TOKEN = 'callback-token';

const CREDENTIALS = { corpId: CORP_ID, token: TOKEN, encodingAesKey: AES_KEY };

const INNER_TEXT = `<xml><ToUserName>corp-1</ToUserName><FromUserName>user-1</FromUserName><CreateTime>1</CreateTime><MsgType>text</MsgType><Content>hello</Content><MsgId>9</MsgId></xml>`;

function signedQuery(timestamp: string, nonce: string, encrypted: string) {
  return {
    timestamp,
    nonce,
    msg_signature: wecomSignature(TOKEN, timestamp, nonce, encrypted),
    echostr: ''
  };
}

function codeOf(error: unknown): string {
  expect(error).toBeInstanceOf(ChannelError);
  return (error as ChannelError).code;
}

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

describe('wecom channel adapter — legacy protocol fidelity', () => {
  it('decodes an encrypted text message exactly as the Go plugin did', () => {
    const ciphertext = wecomEncrypt(AES_KEY, INNER_TEXT, CORP_ID);
    const envelope = `<xml><ToUserName>corp-1</ToUserName><Encrypt>${ciphertext}</Encrypt></xml>`;
    const query = signedQuery('1', 'n-1', ciphertext);
    const outcome = decodeWecomEvent(CREDENTIALS, query, Buffer.from(envelope, 'utf8'));
    expect(outcome.message?.text).toBe('hello');
    expect(outcome.message?.providerConversation).toBe('user:user-1');
    expect(outcome.message?.accountId).toBe(CORP_ID);
    expect(outcome.message?.providerTenantId).toBe(CORP_ID);
    expect(outcome.message?.providerEventId).toBe('wecom-1-9');
    expect(outcome.message?.providerUserId).toBe('user-1');
  });

  it('echoes the decrypted URL-verification echostr', () => {
    const echoCipher = wecomEncrypt(AES_KEY, 'echo-42', CORP_ID);
    const result = verifyWecomEvent(CREDENTIALS, {
      echostr: echoCipher,
      timestamp: '1',
      nonce: '2',
      msg_signature: wecomSignature(TOKEN, '1', '2', echoCipher)
    });
    expect(result).toEqual({ echo: 'echo-42', ok: true });
  });

  it('rejects bad signatures, wrong CorpID trailers and malformed XML', () => {
    const ciphertext = wecomEncrypt(AES_KEY, INNER_TEXT, CORP_ID);
    const envelope = `<xml><ToUserName>corp-1</ToUserName><Encrypt>${ciphertext}</Encrypt></xml>`;
    const badSig = { timestamp: '1', nonce: 'n-1', msg_signature: '0'.repeat(40) };
    expect(
      codeOf(capture(() => decodeWecomEvent(CREDENTIALS, badSig, Buffer.from(envelope, 'utf8'))))
    ).toBe('channel_event_unauthorized');

    const wrongCorpCipher = wecomEncrypt(AES_KEY, INNER_TEXT, 'corp-other');
    const wrongEnvelope = `<xml><ToUserName>corp-other</ToUserName><Encrypt>${wrongCorpCipher}</Encrypt></xml>`;
    expect(
      codeOf(
        capture(() =>
          decodeWecomEvent(
            CREDENTIALS,
            signedQuery('1', 'n-2', wrongCorpCipher),
            Buffer.from(wrongEnvelope, 'utf8')
          )
        )
      )
    ).toBe('channel_event_unauthorized');

    expect(
      codeOf(
        capture(() =>
          decodeWecomEvent(
            CREDENTIALS,
            signedQuery('1', 'n-3', ciphertext),
            Buffer.from('<html/>', 'utf8')
          )
        )
      )
    ).toBe('channel_invalid');
    expect(codeOf(capture(() => decodeWecomEvent(CREDENTIALS, {}, Buffer.alloc(0))))).toBe(
      'channel_invalid'
    );
  });

  it('ignores non-text and empty messages per legacy', () => {
    const image = INNER_TEXT.replace('<MsgType>text</MsgType>', '<MsgType>image</MsgType>');
    const imageCipher = wecomEncrypt(AES_KEY, image, CORP_ID);
    const imageEnvelope = `<xml><Encrypt>${imageCipher}</Encrypt></xml>`;
    expect(
      decodeWecomEvent(
        CREDENTIALS,
        signedQuery('2', 'n-1', imageCipher),
        Buffer.from(imageEnvelope, 'utf8')
      )
    ).toEqual({ ignored: 'unsupported_message_type' });

    const blank = INNER_TEXT.replace(
      '<Content>hello</Content>',
      '<Content><![CDATA[   ]]></Content>'
    );
    const blankCipher = wecomEncrypt(AES_KEY, blank, CORP_ID);
    const blankEnvelope = `<xml><Encrypt>${blankCipher}</Encrypt></xml>`;
    expect(
      decodeWecomEvent(
        CREDENTIALS,
        signedQuery('3', 'n-1', blankCipher),
        Buffer.from(blankEnvelope, 'utf8')
      )
    ).toEqual({ ignored: 'empty_message' });
  });

  it('derives chat: conversations for group messages with a ChatId', () => {
    const group = INNER_TEXT.replace(
      '<MsgId>9</MsgId>',
      '<MsgId>10</MsgId><ChatId>chat-7</ChatId><ChatType>group</ChatType>'
    );
    const cipher = wecomEncrypt(AES_KEY, group, CORP_ID);
    const envelope = `<xml><Encrypt>${cipher}</Encrypt></xml>`;
    const outcome = decodeWecomEvent(
      CREDENTIALS,
      signedQuery('4', 'n-1', cipher),
      Buffer.from(envelope, 'utf8')
    );
    expect(outcome.message?.providerConversation).toBe('chat:chat-7');
  });

  it('round-trips its own framing through the legacy decrypt shape', () => {
    const cipher = wecomEncrypt(AES_KEY, 'ping', CORP_ID);
    expect(wecomDecrypt(AES_KEY, cipher)).toEqual(['ping', CORP_ID]);
    // Truncated ciphertext is invalid, never a guessed plaintext.
    expect(codeOf(capture(() => wecomDecrypt(AES_KEY, cipher.slice(0, 20))))).toBe(
      'channel_invalid'
    );
  });

  it('fails verification closed on missing or wrong material', () => {
    expect(verifyWecomEvent(CREDENTIALS, {})).toEqual({ echo: '', ok: false });
    const echoCipher = wecomEncrypt(AES_KEY, 'echo-42', CORP_ID);
    expect(
      verifyWecomEvent(CREDENTIALS, {
        echostr: echoCipher,
        timestamp: '1',
        nonce: '2',
        msg_signature: wecomSignature('wrong-token', '1', '2', echoCipher)
      })
    ).toEqual({ echo: '', ok: false });
  });
});
