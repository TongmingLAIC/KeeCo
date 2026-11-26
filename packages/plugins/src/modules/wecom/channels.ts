import { withChannelDelivery } from '@keeco/channels';
import { applicationEventHeaders } from '@keeco/channels';
import { wecomMessagingApplication } from './messaging.js';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  timingSafeEqual,
  randomBytes
} from 'node:crypto';
import {
  ChannelError,
  ConfirmedDeliveryRejection,
  splitChannelText,
  type ChannelAdapter,
  type ChannelCredentialsReader,
  type ChannelDecodeOutcome,
  type ChannelEventHeaders,
  type ChannelEventVerifier,
  type InboundMessage
} from '@keeco/channels';
import {
  channelRequestJson,
  deliveryText,
  escapeCardText,
  jsonPost,
  requireZeroCode,
  sendChannelParts,
  type ChannelDeliveryBody
} from '@keeco/channels/delivery';

/**
 * WeCom channel adapter (P19 batch 36) — a fidelity port of the legacy Go
 * `plugins/builtin/channel/wecom` (crypto.go + main.go handleDecode /
 * handleVerify). The WeCom callback contract differs from Lark's:
 *
 *  - authenticity: sha1_hex over SORTED([token, timestamp, nonce, encrypt])
 *    joined without separators, constant-time compared against the
 *    msg_signature QUERY parameter (signatures live in the URL, not headers);
 *  - payload: an XML envelope `<xml><ToUserName>…</ToUserName><Encrypt>…</Encrypt></xml>`
 *    whose Encrypt body is AES-256-CBC — key = base64(EncodingAESKey + "=")
 *    (43-char console key padded to a valid base64 quartet, must decode to
 *    exactly 32 bytes), iv = key[:16] — with the WeCom framing
 *    random16 | msg_len(BE u32) | message | receive_id | PKCS#7 (pad 1..32);
 *  - receive_id must equal the configured CorpID, both for callbacks and
 *    for the URL-verification echostr (which is echoed DECRYPTED, as legacy);
 *  - messages: text only, empty text ignored, conversation is
 *    "user:<FromUserName>" or "chat:<ChatId>" for group chats, and
 *    AccountID = providerTenantId = CorpID, providerEventId
 *    "wecom-<CreateTime>-<MsgId>" — exactly as the deployed Go plugin.
 *
 * XML is parsed with a bounded, CDATA-aware tag extractor instead of a new
 * dependency: the callback envelope and message schemas are fixed and flat
 * (the legacy struct tags pin the same field set), so first-occurrence tag
 * extraction is faithful for this contract.
 *
 * Credentials come from the database plane (0070+0071+0072): app_id = CorpID,
 * verification_token = callback Token, encrypt_key = EncodingAESKey,
 * agent_id = legacy AgentID (outbound only). Missing material fails closed
 * (channel_event_credentials → 503). Identity resolution and conversation
 * start remain deliberately unwired ports (P01/P12).
 */

export interface WecomCredentials {
  readonly corpId: string;
  readonly token: string;
  readonly encodingAesKey: string;
}

type Query = Readonly<Record<string, string | string[] | undefined>>;

function queryString(query: Query, name: string): string {
  const value = query[name];
  return typeof value === 'string' ? value : '';
}

/** Bounded, CDATA-aware first-occurrence tag extraction (fixed flat schema). */
function xmlTag(document: string, tag: string): string {
  const open = document.indexOf(`<${tag}>`);
  if (open < 0) return '';
  const start = open + tag.length + 2;
  const close = document.indexOf(`</${tag}>`, start);
  if (close < 0) return '';
  let value = document.slice(start, close);
  const cdataOpen = value.indexOf('<![CDATA[');
  if (cdataOpen === 0 && value.endsWith(']]>')) value = value.slice(9, -3);
  return value;
}

/** Legacy wecomAESKey: base64(EncodingAESKey + "=") must decode to 32 bytes. */
function wecomAesKey(encodingAesKey: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(`${encodingAesKey.trim()}=`, 'base64');
  } catch {
    throw new ChannelError('channel_event_credentials', 'WeCom encoding AES key is invalid.');
  }
  if (key.length !== 32)
    throw new ChannelError('channel_event_credentials', 'WeCom encoding AES key is invalid.');
  return key;
}

/** Legacy wecomSignature: sha1 over sorted parts joined without separators. */
export function wecomSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string
): string {
  return createHash('sha1')
    .update([token, timestamp, nonce, encrypted].sort().join(''), 'utf8')
    .digest('hex');
}

/** Legacy wecomVerify: constant-time compare against the lowercased signature. */
export function wecomVerify(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
  signature: string
): boolean {
  const want = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  const got = Buffer.from(wecomSignature(token, timestamp, nonce, encrypted), 'utf8');
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Legacy wecomDecrypt: returns [message, receiveID] or throws. */
export function wecomDecrypt(encodingAesKey: string, ciphertext: string): [string, string] {
  const key = wecomAesKey(encodingAesKey);
  let raw: Buffer;
  try {
    raw = Buffer.from(ciphertext.trim(), 'base64');
  } catch {
    throw new ChannelError('channel_invalid', 'WeCom ciphertext is not valid base64.');
  }
  if (raw.length < 32 || raw.length % 32 !== 0)
    throw new ChannelError('channel_invalid', 'WeCom ciphertext has invalid length.');
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(raw), decipher.final()]);
  } catch {
    throw new ChannelError('channel_invalid', 'WeCom ciphertext failed to decrypt.');
  }
  // The callback protocol pads to 32 bytes; Node's AES block padding is 16.
  // Validate and remove the protocol layer exactly once.
  const amount = plain[plain.length - 1]!;
  if (amount < 1 || amount > 32 || amount > plain.length)
    throw new ChannelError('channel_invalid', 'WeCom ciphertext has invalid padding.');
  for (const value of plain.subarray(plain.length - amount))
    if (value !== amount)
      throw new ChannelError('channel_invalid', 'WeCom ciphertext has invalid padding.');
  plain = plain.subarray(0, plain.length - amount);
  if (plain.length < 20) throw new ChannelError('channel_invalid', 'WeCom plaintext is too short.');
  const messageLength = plain.readUInt32BE(16);
  if (20 + messageLength > plain.length)
    throw new ChannelError('channel_invalid', 'WeCom plaintext length is invalid.');
  return [
    plain.subarray(20, 20 + messageLength).toString('utf8'),
    plain.subarray(20 + messageLength).toString('utf8')
  ];
}

/** Test/verification helper: the exact inverse of wecomDecrypt (legacy wecomEncrypt). */
export function wecomEncrypt(encodingAesKey: string, message: string, receiveId: string): string {
  const key = wecomAesKey(encodingAesKey);
  const messageBytes = Buffer.from(message, 'utf8');
  const framing = Buffer.concat([
    randomBytes(16),
    Buffer.from([
      (messageBytes.length >> 24) & 0xff,
      (messageBytes.length >> 16) & 0xff,
      (messageBytes.length >> 8) & 0xff,
      messageBytes.length & 0xff
    ]),
    messageBytes,
    Buffer.from(receiveId, 'utf8')
  ]);
  const padding = 32 - (framing.length % 32);
  const padded = Buffer.concat([framing, Buffer.alloc(padding, padding)]);
  const enc = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  enc.setAutoPadding(false);
  return Buffer.concat([enc.update(padded), enc.final()]).toString('base64');
}

interface WecomPlainMessage {
  fromUserName: string;
  msgType: string;
  content: string;
  msgId: string;
  createTime: string;
  chatId: string;
  chatType: string;
}

function parsePlainMessage(document: string): WecomPlainMessage | null {
  const fromUserName = xmlTag(document, 'FromUserName');
  const msgType = xmlTag(document, 'MsgType');
  const content = xmlTag(document, 'Content');
  const msgId = xmlTag(document, 'MsgId');
  const createTime = xmlTag(document, 'CreateTime');
  // A message document must at least carry the sender and its type.
  if (fromUserName === '' || msgType === '') return null;
  return {
    fromUserName,
    msgType,
    content,
    msgId,
    createTime,
    chatId: xmlTag(document, 'ChatId'),
    chatType: xmlTag(document, 'ChatType')
  };
}

/** Legacy handleDecode: verify → decrypt → normalize one text message. */
export function decodeWecomEvent(
  credentials: WecomCredentials,
  query: Query,
  body: Buffer
): ChannelDecodeOutcome {
  if (body.length === 0) throw new ChannelError('channel_invalid', 'WeCom event body is empty.');
  const document = body.toString('utf8');
  const ciphertext = xmlTag(document, 'Encrypt').trim();
  if (ciphertext === '')
    throw new ChannelError('channel_invalid', 'WeCom event envelope has no Encrypt element.');
  const timestamp = queryString(query, 'timestamp');
  const nonce = queryString(query, 'nonce');
  const signature = queryString(query, 'msg_signature');
  if (!wecomVerify(credentials.token, timestamp, nonce, ciphertext, signature))
    throw new ChannelError(
      'channel_event_unauthorized',
      'WeCom event signature verification failed.'
    );
  const [message, receiveId] = wecomDecrypt(credentials.encodingAesKey, ciphertext);
  if (receiveId !== credentials.corpId)
    throw new ChannelError('channel_event_unauthorized', 'WeCom event receive id mismatch.');
  const plain = parsePlainMessage(message);
  if (plain === null) throw new ChannelError('channel_invalid', 'WeCom message is not valid XML.');
  if (plain.msgType !== 'text') return { ignored: 'unsupported_message_type' };
  const text = plain.content.trim();
  if (text === '') return { ignored: 'empty_message' };
  let conversation = `user:${plain.fromUserName}`;
  if (plain.chatType === 'group' && plain.chatId.trim() !== '')
    conversation = `chat:${plain.chatId}`;
  const corp = credentials.corpId.trim();
  const normalized: InboundMessage = {
    provider: 'wecom',
    accountId: corp,
    providerTenantId: corp,
    providerEventId: `wecom-${plain.createTime}-${plain.msgId}`,
    providerConversation: conversation,
    providerUserId: plain.fromUserName,
    text
  };
  return { message: normalized };
}

/** Legacy handleVerify: echostr signature + decrypt + CorpID match, echo plain. */
export function verifyWecomEvent(
  credentials: WecomCredentials,
  query: Query
): { echo: string; ok: boolean } {
  const echo = queryString(query, 'echostr').trim();
  if (echo === '') return { echo: '', ok: false };
  if (
    !wecomVerify(
      credentials.token,
      queryString(query, 'timestamp'),
      queryString(query, 'nonce'),
      echo,
      queryString(query, 'msg_signature')
    )
  )
    return { echo: '', ok: false };
  try {
    const [plain, receiveId] = wecomDecrypt(credentials.encodingAesKey, echo);
    if (receiveId !== credentials.corpId) return { echo: '', ok: false };
    return { echo: plain, ok: true };
  } catch {
    return { echo: '', ok: false };
  }
}

export interface WecomChannelAdapterOptions {
  credentials: ChannelCredentialsReader;
  apiBase?: string;
}

export async function sendWecomMessage(
  credentials: { appId: string; appSecret: string; agentId: number },
  delivery: ChannelDeliveryBody,
  apiBase = 'https://qyapi.weixin.qq.com'
): Promise<void> {
  const text = deliveryText(delivery);
  const conversation = delivery.providerConversation.trim();
  const group = conversation.startsWith('chat:');
  const destination = conversation.replace(/^(?:user:|chat:)/, '');
  if (
    !destination ||
    (!group && (!Number.isSafeInteger(credentials.agentId) || credentials.agentId <= 0))
  )
    throw new Error('invalid_request');
  const token = await channelRequestJson(
    `${apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(credentials.appId)}&corpsecret=${encodeURIComponent(credentials.appSecret)}`,
    {},
    'token'
  );
  if (token['errcode'] !== 0 || typeof token['access_token'] !== 'string' || !token['access_token'])
    throw new ConfirmedDeliveryRejection('delivery_failed');
  const content = delivery.content;
  const parts: Record<string, unknown>[] =
    content?.type === 'genui' &&
    !group &&
    Buffer.byteLength(content.title) <= 128 &&
    Buffer.byteLength(escapeCardText(content.summary)) <= 512
      ? [
          {
            msgtype: 'textcard',
            textcard: {
              title: content.title,
              description: escapeCardText(content.summary || content.title),
              url: content.url,
              btntxt: '打开'
            }
          }
        ]
      : splitChannelText(text, 2048).map((part) => ({ msgtype: 'text', text: { content: part } }));
  await sendChannelParts(parts, async (part) => {
    const result = await channelRequestJson(
      `${apiBase}/cgi-bin/${group ? 'appchat/send' : 'message/send'}?access_token=${encodeURIComponent(token['access_token'] as string)}`,
      jsonPost({
        ...(group
          ? { chatid: destination }
          : { touser: destination, agentid: credentials.agentId }),
        ...part
      })
    );
    requireZeroCode(result, 'errcode');
    if (result['invaliduser'] || result['invalidparty'] || result['invalidtag'])
      throw new ConfirmedDeliveryRejection('delivery_failed');
  });
}

export function createWecomChannelAdapter(options: WecomChannelAdapterOptions): ChannelAdapter {
  const { credentials } = options;
  const resolve = async (): Promise<WecomCredentials> => {
    const view = await credentials.resolve('wecom');
    if (view === null)
      throw new ChannelError(
        'channel_event_credentials',
        'WeCom channel credentials are not configured.'
      );
    // Legacy activation requires the full callback material; fail closed.
    if (
      view.appId.trim() === '' ||
      view.verificationToken.trim() === '' ||
      view.encryptKey.trim() === ''
    )
      throw new ChannelError(
        'channel_event_credentials',
        'WeCom channel credentials carry no verification material.'
      );
    return {
      corpId: view.appId,
      token: view.verificationToken,
      encodingAesKey: view.encryptKey
    };
  };
  const decoder: ChannelEventVerifier & {
    decode(
      hostname: string,
      headers: ChannelEventHeaders,
      body: Buffer
    ): Promise<ChannelDecodeOutcome>;
  } = {
    async decode(
      _hostname: string,
      headers: ChannelEventHeaders,
      body: Buffer
    ): Promise<ChannelDecodeOutcome> {
      headers = applicationEventHeaders(headers, wecomMessagingApplication.webhook);
      return decodeWecomEvent(await resolve(), headers.query, body);
    },
    async verify(_hostname: string, query: Query): Promise<{ echo: string; ok: boolean }> {
      return verifyWecomEvent(await resolve(), query);
    }
  };
  return {
    provider: 'wecom',
    application: wecomMessagingApplication,
    capabilities: wecomMessagingApplication.capabilities,
    decoder,
    sender: {
      async send(delivery) {
        return withChannelDelivery('wecom', credentials, delivery, async (view, selected) => {
          if (!view.appSecret.trim())
            throw new ChannelError('channel_event_credentials', 'Application secret unavailable.');
          await sendWecomMessage(view, selected, options.apiBase);
        });
      }
    }
  };
}
