import { withChannelDelivery } from '@keeco/channels';
import { applicationEventHeaders } from '@keeco/channels';
import { wechatMessagingApplication } from './messaging.js';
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
  type OutboundDelivery
} from '@keeco/channels';
import {
  channelRequestJson,
  deliveryText,
  jsonPost,
  requireZeroCode,
  sendChannelParts,
  type ChannelDeliveryBody
} from '@keeco/channels/delivery';

/**
 * WeChat official-account callback verification, decoding and message delivery.
 * The callback contract:
 *
 *  - authenticity: sha1_hex over SORTED([token, timestamp, nonce, encrypt])
 *    joined without separators, constant-time compared against the
 *    `msg_signature` QUERY parameter for ciphertext. Plaintext callbacks and
 *    initial URL verification use `signature` over token/timestamp/nonce;
 *    the encrypted receive id trailer must equal the configured AppID;
 *  - decrypted plaintext is the same flat XML schema as the envelope
 *    (ToUserName/FromUserName/CreateTime/MsgType/Event/Content/MsgId);
 *  - subscribe events answer ignored; non-text ignored; a binding code
 *    (`^(?:绑定|bind|/start)\s+([0-9a-fA-F]{4,16})$`) returns the legacy
 *    binding descriptor — the surface reports it bounded (P01 gap), never
 *    acknowledged as bound;
 *  - messages: AccountID = providerTenantId = AppID, providerEventId
 *    "wechat-<CreateTime>-<MsgId>", conversation "user:<FromUserName>";
 *  - URL verification echoes the DECRYPTED echostr when its receive id
 *    equals the AppID;
 *  - send: /cgi-bin/token (client_credential) then
 *    /cgi-bin/message/custom/send with {touser, msgtype: "text"}.
 *
 * Credentials come from the database plane: app_id = AppID,
 * app_secret = AppSecret, verification_token = Token,
 * encrypt_key = EncodingAESKey. Plaintext callbacks require app_id + token;
 * encrypted callbacks additionally require the encoding key, fail closed
 * otherwise. apiBase is injectable for tests; production defaults to
 * https://api.weixin.qq.com exactly as legacy.
 */

const DEFAULT_API_BASE = 'https://api.weixin.qq.com';

/** Legacy bindingPattern: `^(?:绑定|bind|/start)\s+([0-9a-fA-F]{4,16})$`. */
const BINDING_PATTERN = /^(?:绑定|bind|\/start)\s+([0-9a-fA-F]{4,16})$/;

const BINDING_ACKNOWLEDGE_TEXT = '绑定成功，现在可以直接发消息与我对话了。';

export interface WechatCredentials {
  readonly appId: string;
  readonly appSecret: string;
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

/** Legacy wechatAESKey: base64(EncodingAESKey + "=") must decode to 32 bytes. */
function wechatAesKey(encodingAesKey: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(`${encodingAesKey.trim()}=`, 'base64');
  } catch {
    throw new ChannelError('channel_event_credentials', 'WeChat encoding AES key is invalid.');
  }
  if (key.length !== 32)
    throw new ChannelError('channel_event_credentials', 'WeChat encoding AES key is invalid.');
  return key;
}

/** Legacy wechatSignature: sha1 over sorted parts joined without separators. */
export function wechatSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string
): string {
  return createHash('sha1')
    .update([token, timestamp, nonce, encrypted].sort().join(''), 'utf8')
    .digest('hex');
}

/** Legacy wechatVerify: constant-time compare against the lowercased signature. */
export function wechatVerify(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
  signature: string
): boolean {
  const want = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  const got = Buffer.from(wechatSignature(token, timestamp, nonce, encrypted), 'utf8');
  return want.length === got.length && timingSafeEqual(want, got);
}

function callbackAuthenticated(
  credentials: WechatCredentials,
  query: Query,
  encrypted?: string
): boolean {
  const timestamp = queryString(query, 'timestamp');
  const nonce = queryString(query, 'nonce');
  return (
    credentials.appId.trim() !== '' &&
    credentials.token.trim() !== '' &&
    timestamp.trim() !== '' &&
    nonce.trim() !== '' &&
    wechatVerify(
      credentials.token,
      timestamp,
      nonce,
      encrypted ?? '',
      queryString(query, encrypted === undefined ? 'signature' : 'msg_signature')
    )
  );
}

/** Legacy wechatDecrypt: returns [message, receiveID] or throws. */
export function wechatDecrypt(encodingAesKey: string, ciphertext: string): [string, string] {
  const key = wechatAesKey(encodingAesKey);
  let raw: Buffer;
  try {
    raw = Buffer.from(ciphertext.trim(), 'base64');
  } catch {
    throw new ChannelError('channel_invalid', 'WeChat ciphertext is not valid base64.');
  }
  if (raw.length < 32 || raw.length % 32 !== 0)
    throw new ChannelError('channel_invalid', 'WeChat ciphertext has invalid length.');
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(raw), decipher.final()]);
  } catch {
    throw new ChannelError('channel_invalid', 'WeChat ciphertext failed to decrypt.');
  }
  // The platform uses one 32-byte PKCS#7 layer, not Node's 16-byte AES padding.
  const amount = plain[plain.length - 1]!;
  if (amount < 1 || amount > 32 || amount > plain.length)
    throw new ChannelError('channel_invalid', 'WeChat ciphertext has invalid padding.');
  for (const value of plain.subarray(plain.length - amount))
    if (value !== amount)
      throw new ChannelError('channel_invalid', 'WeChat ciphertext has invalid padding.');
  plain = plain.subarray(0, plain.length - amount);
  if (plain.length < 20)
    throw new ChannelError('channel_invalid', 'WeChat plaintext is too short.');
  const messageLength = plain.readUInt32BE(16);
  if (20 + messageLength > plain.length)
    throw new ChannelError('channel_invalid', 'WeChat plaintext length is invalid.');
  return [
    plain.subarray(20, 20 + messageLength).toString('utf8'),
    plain.subarray(20 + messageLength).toString('utf8')
  ];
}

/** Test/verification helper: the exact inverse of wechatDecrypt. */
export function wechatEncrypt(encodingAesKey: string, message: string, receiveId: string): string {
  const key = wechatAesKey(encodingAesKey);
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
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

interface WechatEnvelope {
  readonly toUserName: string;
  readonly encrypt: string;
  readonly fromUserName: string;
  readonly msgType: string;
  readonly event: string;
  readonly content: string;
  readonly msgId: string;
  readonly createTime: string;
}

function parseEnvelope(document: string): WechatEnvelope {
  return {
    toUserName: xmlTag(document, 'ToUserName'),
    encrypt: xmlTag(document, 'Encrypt'),
    fromUserName: xmlTag(document, 'FromUserName'),
    msgType: xmlTag(document, 'MsgType'),
    event: xmlTag(document, 'Event'),
    content: xmlTag(document, 'Content'),
    msgId: xmlTag(document, 'MsgId'),
    createTime: xmlTag(document, 'CreateTime')
  };
}

/** Legacy handleDecode: envelope → (verify+decrypt) → event/binding/message. */
export function decodeWechatEvent(
  credentials: WechatCredentials,
  query: Query,
  body: Buffer
): ChannelDecodeOutcome {
  if (body.length === 0) throw new ChannelError('channel_invalid', 'WeChat event body is empty.');
  let envelope: WechatEnvelope;
  try {
    envelope = parseEnvelope(body.toString('utf8'));
  } catch {
    throw new ChannelError('channel_invalid', 'WeChat event body is not parseable XML.');
  }
  // Legacy decodes any XML-parseable document: a vacuous struct (e.g.
  // <html/>) flows to ignored unsupported_message_type below, while a body
  // with no XML markup at all is not XML (legacy unmarshal error → invalid).
  if (!body.toString('utf8').includes('<'))
    throw new ChannelError('channel_invalid', 'WeChat event body is not parseable XML.');
  if (!credentials.appId.trim() || !credentials.token.trim())
    throw new ChannelError(
      'channel_event_credentials',
      'WeChat callback credentials are incomplete.'
    );
  const encrypted = envelope.encrypt.trim() !== '';
  if (
    (!encrypted &&
      (queryString(query, 'encrypt_type') === 'aes' || query['msg_signature'] !== undefined)) ||
    !callbackAuthenticated(credentials, query, encrypted ? envelope.encrypt : undefined)
  )
    throw new ChannelError(
      'channel_event_unauthorized',
      'WeChat event signature verification failed.'
    );
  let plain = envelope;
  if (encrypted) {
    const [message, receiveId] = wechatDecrypt(credentials.encodingAesKey, envelope.encrypt);
    if (receiveId !== credentials.appId)
      throw new ChannelError('channel_event_unauthorized', 'WeChat event receive id mismatch.');
    plain = parseEnvelope(message);
  }
  if (plain.msgType === 'event' && plain.event === 'subscribe')
    return { ignored: 'subscribe_event' };
  if (plain.msgType !== 'text') return { ignored: 'unsupported_message_type' };
  const content = plain.content.trim();
  const appId = credentials.appId.trim();
  const match = BINDING_PATTERN.exec(content);
  if (match !== null)
    return {
      binding: {
        providerUserId: plain.fromUserName,
        providerTenantId: appId,
        code: match[1]!,
        acknowledgeText: BINDING_ACKNOWLEDGE_TEXT,
        providerConversation: `user:${plain.fromUserName}`
      }
    };
  return {
    message: {
      provider: 'wechat',
      accountId: appId,
      providerTenantId: appId,
      providerEventId: `wechat-${plain.createTime}-${plain.msgId}`,
      providerConversation: `user:${plain.fromUserName}`,
      providerUserId: plain.fromUserName,
      text: content
    }
  };
}

/** Verify the plaintext URL challenge, or an explicitly encrypted challenge. */
export function verifyWechatEvent(
  credentials: WechatCredentials,
  query: Query
): { echo: string; ok: boolean } {
  const echo = queryString(query, 'echostr');
  if (echo.trim() === '') return { echo: '', ok: false };
  const encrypted =
    queryString(query, 'encrypt_type') === 'aes' || query['msg_signature'] !== undefined;
  if (!callbackAuthenticated(credentials, query, encrypted ? echo : undefined))
    return { echo: '', ok: false };
  if (!encrypted) return { echo, ok: true };
  try {
    const [plain, receiveId] = wechatDecrypt(credentials.encodingAesKey, echo);
    if (receiveId !== credentials.appId) return { echo: '', ok: false };
    return { echo: plain, ok: true };
  } catch {
    return { echo: '', ok: false };
  }
}

/** Legacy handleSend: client_credential token, then custom text message. */
export async function sendWechatMessage(
  credentials: Pick<WechatCredentials, 'appId' | 'appSecret'>,
  delivery: ChannelDeliveryBody,
  apiBase: string = DEFAULT_API_BASE
): Promise<void> {
  const text = deliveryText(delivery);
  const openId = delivery.providerConversation.trim().replace(/^user:/, '');
  if (openId === '') throw new Error('invalid_request');
  const tokenEnvelope = await channelRequestJson(
    `${apiBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(credentials.appId)}&secret=${encodeURIComponent(credentials.appSecret)}`,
    {},
    'token'
  );
  const accessToken =
    typeof tokenEnvelope['access_token'] === 'string' ? tokenEnvelope['access_token'] : '';
  if (accessToken === '') throw new ConfirmedDeliveryRejection('delivery_failed');
  await sendChannelParts(splitChannelText(text, 2048), async (part) => {
    const result = await channelRequestJson(
      `${apiBase}/cgi-bin/message/custom/send?access_token=${encodeURIComponent(accessToken)}`,
      jsonPost({ touser: openId, msgtype: 'text', text: { content: part } })
    );
    requireZeroCode(result, 'errcode');
  });
}

export interface WechatChannelAdapterOptions {
  credentials: ChannelCredentialsReader;
  /** Test seam: overrides the legacy default https://api.weixin.qq.com. */
  apiBase?: string;
}

export function createWechatChannelAdapter(options: WechatChannelAdapterOptions): ChannelAdapter {
  const { credentials } = options;
  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const resolve = async (): Promise<WechatCredentials> => {
    const view = await credentials.resolve('wechat');
    if (view === null)
      throw new ChannelError(
        'channel_event_credentials',
        'WeChat channel credentials are not configured.'
      );
    if (view.appId.trim() === '')
      throw new ChannelError(
        'channel_event_credentials',
        'WeChat channel credentials carry no app id.'
      );
    return {
      appId: view.appId,
      appSecret: view.appSecret,
      token: view.verificationToken,
      encodingAesKey: view.encryptKey
    };
  };
  const callbackCredentials = async (): Promise<WechatCredentials> => {
    const view = await resolve();
    if (view.token.trim() === '')
      throw new ChannelError(
        'channel_event_credentials',
        'WeChat channel callback credentials are incomplete.'
      );
    return view;
  };
  const decoder: ChannelEventVerifier & {
    decode(
      hostname: string,
      headers: ChannelEventHeaders,
      body: Buffer
    ): Promise<ChannelDecodeOutcome>;
  } = {
    async decode(_hostname: string, headers: ChannelEventHeaders, body: Buffer) {
      headers = applicationEventHeaders(headers, wechatMessagingApplication.webhook);
      return decodeWechatEvent(await callbackCredentials(), headers.query, body);
    },
    async verify(_hostname: string, query: Query) {
      return verifyWechatEvent(await callbackCredentials(), query);
    }
  };
  return {
    provider: 'wechat',
    application: wechatMessagingApplication,
    capabilities: wechatMessagingApplication.capabilities,
    decoder,
    sender: {
      async send(delivery: OutboundDelivery): Promise<void> {
        return withChannelDelivery('wechat', credentials, delivery, async (view, selected) => {
          if (!view.appSecret.trim())
            throw new ChannelError('channel_event_credentials', 'Application secret unavailable.');
          await sendWechatMessage(view, selected, apiBase);
        });
      }
    }
  };
}
