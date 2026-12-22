export { knowledgeConsentCard } from './knowledge-actions.js';
import { knowledgeCommand, knowledgeConfirmation } from './knowledge-actions.js';
import { validateFeishuCardV2, type FeishuCardV2 } from './card.js';
import { knowledgeCommand, knowledgeConfirmation } from './knowledge-actions.js';
export { knowledgeConsentCard } from './knowledge-actions.js';
export { validateFeishuCardV2, type FeishuCardV2 } from './card.js';
import { applicationEventHeaders } from '@keeco/channels';
import { feishuMessagingApplication } from './messaging.js';
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import {
  ChannelError,
  ConfirmedDeliveryRejection,
  splitChannelText,
  validateChannelContent,
  type ChannelContent,
  type OutboundReceipt,
  type OutboundDelivery,
  type ChannelCredentialsView,
  type ChannelAdapter,
  type ChannelCredentialsReader,
  type ChannelDecodeOutcome,
  type ChannelEventHeaders,
  type InboundMessage
} from '@keeco/channels';
import {
  channelRequestJson,
  deliveryText,
  jsonPost,
  requireZeroCode,
  sendChannelParts,
  type ChannelDeliveryBody
} from '@keeco/channels/delivery';

const RECEIVE_MESSAGE_EVENT = 'im.message.receive_v1';

export interface FeishuCredentials {
  readonly appId: string;
  readonly verificationToken: string;
  readonly encryptKey: string;
  readonly botOpenId: string;
  readonly groupMentions: boolean;
  readonly timestampWindowSec: number;
}

interface FeishuMention {
  key?: unknown;
  id?: { open_id?: unknown };
  name?: unknown;
}

interface FeishuEnvelope {
  schema?: unknown;
  challenge?: unknown;
  token?: unknown;
  type?: unknown;
  header?: {
    event_id?: unknown;
    event_type?: unknown;
    tenant_key?: unknown;
    app_id?: unknown;
    token?: unknown;
  };
  event?: {
    sender?: {
      sender_id?: { open_id?: unknown };
      sender_type?: unknown;
      tenant_key?: unknown;
    };
    message?: {
      create_time?: unknown;
      message_id?: unknown;
      chat_id?: unknown;
      chat_type?: unknown;
      message_type?: unknown;
      content?: unknown;
      mentions?: FeishuMention[];
    };
  };
}

interface FeishuEvent {
  readonly appId: string;
  readonly tenantKey: string;
  readonly senderTenantKey: string;
  readonly eventId: string;
  readonly messageId: string;
  readonly senderOpenId: string;
  readonly senderType: string;
  readonly chatId: string;
  readonly chatType: string;
  readonly messageType: string;
  readonly content: string;
  readonly mentions: readonly FeishuMention[];
}

type FeishuOutcome = Exclude<ChannelDecodeOutcome, { readonly binding: unknown }>;

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function firstNonEmpty(values: string[]): string {
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}

/** Legacy secureEqual: trim both sides; empty or unequal length never matches. */
function secureEqual(left: string, right: string): boolean {
  const l = Buffer.from(left.trim(), 'utf8');
  const r = Buffer.from(right.trim(), 'utf8');
  if (l.length === 0 || r.length === 0 || l.length !== r.length) return false;
  return timingSafeEqual(l, r);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Legacy decryptEvent: AES-256-CBC, key = sha256(encrypt_key), PKCS#7. */
function decryptEvent(encrypted: string, encryptKey: string): Buffer {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  let decoded: Buffer;
  try {
    decoded = Buffer.from(encrypted.trim(), 'base64');
  } catch {
    throw new ChannelError('channel_invalid', 'Feishu encrypted event is not valid base64.');
  }
  if (decoded.length < 32 || decoded.length % 16 !== 0)
    throw new ChannelError('channel_invalid', 'Feishu encrypted event has invalid length.');
  const iv = decoded.subarray(0, 16);
  const ciphertext = decoded.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  let partial: Buffer | undefined;
  try {
    partial = decipher.update(ciphertext);
    // Node validates and removes the single PKCS#7 padding layer at final().
    // Removing it again corrupts valid platform JSON and challenges.
    return Buffer.concat([partial, decipher.final()]);
  } catch {
    throw new ChannelError('channel_invalid', 'Feishu encrypted event failed to decrypt.');
  } finally {
    partial?.fill(0);
    key.fill(0);
  }
}

/** Legacy validTimestamp: |now - timestamp| <= window; window <= 0 disables. */
function validTimestamp(timestamp: string, now: Date, windowSec: number): boolean {
  if (windowSec <= 0) return true;
  const trimmed = timestamp.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds)) return false;
  const delta = Math.abs(now.getTime() / 1000 - seconds);
  return delta <= windowSec;
}

/** Legacy validSignature: non-empty parts + replay window + sha256 hex. */
function validSignature(
  headers: ChannelEventHeaders,
  body: Buffer,
  encryptKey: string,
  now: Date,
  windowSec: number
): boolean {
  const timestamp = headers.timestamp.trim();
  const nonce = headers.nonce.trim();
  const signature = headers.signature.trim().toLowerCase();
  if (timestamp === '' || nonce === '' || signature === '') return false;
  if (!validTimestamp(timestamp, now, windowSec)) return false;
  return secureEqual(
    signature,
    sha256Hex(`${timestamp}${nonce}${encryptKey}${body.toString('utf8')}`)
  );
}

function parseMentions(raw: unknown): FeishuEvent['mentions'] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw))
    throw new ChannelError('channel_invalid', 'Feishu message mentions must be an array.');
  const keys = new Set<string>();
  return raw.map((mention: unknown) => {
    if (!mention || typeof mention !== 'object' || Array.isArray(mention))
      throw new ChannelError('channel_invalid', 'Feishu message mention entry must be an object.');
    const record = mention as { key?: unknown; id?: unknown };
    const idRecord =
      record.id && typeof record.id === 'object' && !Array.isArray(record.id)
        ? (record.id as { open_id?: unknown })
        : undefined;
    const key = asText(record.key);
    if (/^@_user_\d+$/.test(key)) {
      if (keys.has(key))
        throw new ChannelError('channel_invalid', 'Ambiguous Feishu message mention.');
      keys.add(key);
    }
    return {
      key,
      name: asText((mention as { name?: unknown }).name),
      id: { open_id: asText(idRecord?.open_id) }
    };
  });
}

function eventFromEnvelope(envelope: FeishuEnvelope): FeishuEvent {
  return {
    appId: asText(envelope.header?.['app_id']),
    tenantKey: firstNonEmpty([
      asText(envelope.header?.['tenant_key']),
      asText(envelope.event?.['sender']?.['tenant_key'])
    ]),
    senderTenantKey: asText(envelope.event?.['sender']?.['tenant_key']).trim(),
    eventId: asText(envelope.header?.['event_id']).trim(),
    messageId: asText(envelope.event?.message?.message_id).trim(),
    senderOpenId: asText(envelope.event?.['sender']?.['sender_id']?.['open_id']),
    senderType: asText(envelope.event?.['sender']?.['sender_type']),
    chatId: asText(envelope.event?.['message']?.['chat_id']),
    chatType: asText(envelope.event?.['message']?.['chat_type']),
    messageType: asText(envelope.event?.['message']?.['message_type']),
    content: asText(envelope.event?.['message']?.['content']),
    mentions: parseMentions(envelope.event?.['message']?.['mentions'])
  };
}

function postText(
  content: Record<string, unknown>,
  mention: (key: string, fallback?: string) => string
): string {
  const invalid = () => new ChannelError('channel_invalid', 'Invalid Feishu post content.');
  // The expanded content has structured at nodes. Raw Markdown may contain literal @ keys.
  const expanded = content['content'];
  const rows =
    Array.isArray(expanded) && !expanded.length
      ? (content['content_v2'] ?? expanded)
      : (expanded ?? content['content_v2']);
  if (!Array.isArray(rows)) throw invalid();
  const lines = [asText(content['title'])];
  let hasText = !!lines[0]?.trim();
  for (const row of rows) {
    if (!Array.isArray(row)) throw invalid();
    const parts: string[] = [];
    for (const item of row) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid();
      const node = item as Record<string, unknown>;
      const text = asText(node['text']);
      switch (node['tag']) {
        case 'text':
          hasText ||= !!text.trim();
          parts.push(styledText(text, node['style']));
          break;
        case 'md': {
          const markdown = text.replace(/!\[[^\]\r\n]*\]\([^()\r\n]*\)/g, '[图片未读取]');
          hasText ||= !!markdown.replaceAll('[图片未读取]', '').trim();
          parts.push(markdown);
          break;
        }
        case 'at':
          hasText ||= !!text.trim();
          parts.push(mention(asText(node['user_id']), asText(node['user_name'])));
          break;
        }
        case 'at': {
          const label = mention(asText(node['user_id']), asText(node['user_name']));
          hasText ||= !!label;
          parts.push(label);
          break;
        }
        case 'a': {
          const href = asText(node['href']);
          const link = /^https?:\/\//i.test(href) && URL.canParse(href);
          hasText ||= !!text.trim() || link;
          parts.push(link && href !== text ? (text ? `[${text}](${href})` : href) : text);
          break;
        }
        case 'code_block':
          hasText ||= !!text.trim();
          if (text.trim()) parts.push(['```' + asText(node['language']), text, '```'].join('\n'));
          break;
        case 'hr':
          parts.push('---');
          break;
        case 'emotion': {
          const emoji = asText(node['emoji_type']);
          if (/^[A-Za-z0-9_-]{1,64}$/.test(emoji)) parts.push(`[${emoji}]`);
          break;
        }
        case 'img':
          parts.push('[图片未读取]');
          break;
        case 'media':
          parts.push('[视频未读取]');
          break;
        default:
          parts.push(' ');
      }
    }
    lines.push(parts.join(''));
  }
  return hasText ? lines.join('\n') : '';
}

function styledText(text: string, style: unknown) {
  if (!text.trim() || !Array.isArray(style)) return text;
  if (style.includes('bold')) text = `**${text}**`;
  if (style.includes('italic')) text = `*${text}*`;
  if (style.includes('lineThrough')) text = `~~${text}~~`;
  if (style.includes('underline')) text = `<u>${text}</u>`;
  return text;
}

function normalize(event: FeishuEvent, credentials: FeishuCredentials): FeishuOutcome {
  if (event.senderType !== 'user') return { ignored: 'unsupported_sender' };
  if (event.tenantKey && event.senderTenantKey && event.tenantKey !== event.senderTenantKey)
    return { ignored: 'external_sender' };
  if (event.messageType !== 'text' && event.messageType !== 'post')
    return { ignored: 'unsupported_message_type' };
  const botKeys = new Set<string>();
  let matchedBotMention = false;
  if (event.chatType !== 'p2p') {
    if (event.chatType !== 'group' || !credentials.groupMentions)
      return { ignored: 'group_chat_not_enabled' };
    if (!credentials.botOpenId.trim()) return { ignored: 'bot_identity_unavailable' };
    if (!Array.isArray(event.mentions))
      throw new ChannelError('channel_invalid', 'Invalid Feishu message mentions.');
    for (const entry of event.mentions) {
      const key = asText(entry?.key);
      if (entry?.id?.open_id === credentials.botOpenId) {
        if (/^@_user_\d+$/.test(key)) botKeys.add(key);
        else if (key === '') matchedBotMention = true;
      }
    }
  }
  let content: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(event.content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('not an object');
    content = parsed as Record<string, unknown>;
  } catch {
    throw new ChannelError('channel_invalid', 'Feishu message content is not valid JSON.');
  }
  let mentioned = matchedBotMention;
  const mention = (key: string, fallback = '') => {
    const entry = event.mentions.find((item) => item.key === key);
    if (event.chatType === 'group' && botKeys.has(key)) {
      mentioned = true;
      return '';
    }
    const name = (asText(entry?.name) || fallback)
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
      .trim()
      .slice(0, 128);
    return name ? `@${name}` : /^@_user_\d+$/.test(key) ? key : '@成员';
  };
  const text =
    event.messageType === 'post'
      ? postText(content, mention)
      : asText(content['text']).replace(/@_user_\d+/g, (key) => mention(key));
  if (event.chatType === 'group' && !mentioned) return { ignored: 'bot_not_mentioned' };
  if (text.trim() === '') return { ignored: 'empty_message' };
  const accountId = firstNonEmpty([event.appId, credentials.appId]);
  const message: InboundMessage = {
    provider: 'feishu',
    accountId,
    providerTenantId: event.tenantKey || event.senderTenantKey,
    // Feishu can redeliver the same message under different event IDs.
    providerEventId: event.messageId || event.eventId,
    providerConversation: event.chatId,
    providerUserId: event.senderOpenId,
    text: text.trim()
  };
  if (
    message.accountId === '' ||
    message.providerTenantId === '' ||
    event.eventId === '' ||
    message.providerConversation === '' ||
    message.providerUserId === ''
  )
    throw new ChannelError('channel_invalid', 'Feishu message is missing identity fields.');
  return { message };
}

/** Legacy Decode: verify → (decrypt) → token → challenge → schema → normalize. */
export function decodeFeishuEvent(
  credentials: FeishuCredentials,
  headers: ChannelEventHeaders,
  body: Buffer,
  now: Date
): FeishuOutcome {
  if (body.length === 0) throw new ChannelError('channel_invalid', 'Feishu event body is empty.');
  let payload = body;
  if (credentials.encryptKey.trim() !== '') {
    if (!validSignature(headers, body, credentials.encryptKey, now, credentials.timestampWindowSec))
      throw new ChannelError(
        'channel_event_unauthorized',
        'Feishu event signature verification failed.'
      );
    let encrypted = '';
    try {
      const parsed: unknown = JSON.parse(body.toString('utf8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        encrypted = asText((parsed as { encrypt?: unknown })['encrypt']);
    } catch {
      encrypted = '';
    }
    if (encrypted.trim() === '')
      throw new ChannelError(
        'channel_invalid',
        'Feishu encrypted event is missing the encrypt field.'
      );
    payload = decryptEvent(encrypted, credentials.encryptKey);
  }
  let envelope: FeishuEnvelope;
  try {
    const parsed: unknown = JSON.parse(payload.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('not an object');
    envelope = parsed as FeishuEnvelope;
  } catch {
    throw new ChannelError('channel_invalid', 'Feishu event body is not JSON.');
  }
  const token = firstNonEmpty([asText(envelope.header?.['token']), asText(envelope['token'])]);
  if (credentials.verificationToken !== '' && !secureEqual(token, credentials.verificationToken))
    throw new ChannelError('channel_event_unauthorized', 'Feishu event token verification failed.');
  const challenge = asText(envelope['challenge']);
  if (challenge !== '') {
    if (asText(envelope['type']) !== 'url_verification')
      throw new ChannelError('channel_invalid', 'Feishu challenge on a non-verification event.');
    return { challenge };
  }
  if (asText(envelope['schema']) !== '2.0')
    throw new ChannelError('channel_invalid', 'Feishu event schema is not 2.0.');
  const headerAppId = asText(envelope.header?.['app_id']);
  if (credentials.appId !== '' && headerAppId !== credentials.appId)
    throw new ChannelError('channel_event_unauthorized', 'Feishu event app id mismatch.');
  const eventType = asText(envelope.header?.['event_type']);
  const signed =
    credentials.encryptKey.trim() !== '' &&
    credentials.appId.trim() !== '' &&
    /^\d+$/.test(headers.timestamp) &&
    validTimestamp(headers.timestamp, now, 300);
  if (eventType === 'card.action.trigger') {
    const interaction = signed && knowledgeConfirmation(envelope, Number(headers.timestamp) * 1000);
    return interaction ? { interaction } : { ignored: 'unsupported_card_action' };
  }
  if (eventType !== RECEIVE_MESSAGE_EVENT) return { ignored: 'unsupported_event' };
  const event = eventFromEnvelope(envelope);
  const outcome = normalize(event, credentials);
  if (!outcome.message) return outcome;
  const command = knowledgeCommand(outcome.message.text);
  if (!command) return outcome;
  const created = asText(envelope.event?.message?.create_time);
  if (
    !signed ||
    event.chatType !== 'p2p' ||
    event.messageType !== 'text' ||
    event.mentions.length !== 0 ||
    !event.tenantKey ||
    event.senderTenantKey !== event.tenantKey ||
    !/^om_[\w-]{1,128}$/.test(event.messageId) ||
    !/^oc_[\w-]{1,100}$/.test(event.chatId) ||
    !/^ou_[\w-]{1,100}$/.test(event.senderOpenId) ||
    !/^\d{13}$/.test(created) ||
    Math.abs(now.getTime() - Number(created)) > 300_000
  )
    return { ignored: 'unsupported_knowledge_command' };
  const { text: _text, provider: _provider, ...source } = outcome.message;
  return {
    interaction: { ...source, ...command, messageId: event.messageId, occurredAt: Number(created) }
  };
}

export interface FeishuChannelAdapterOptions {
  captureInstallation?: (tenantId: string) => Promise<() => Promise<void>>;
  credentials: ChannelCredentialsReader;
  apiBase?: string;
  /** Legacy adapters retain their existing transport. Installed adapters must
   * supply the trusted installation/resource authority below. */
  withDelivery?: FeishuDeliveryAuthority;
}

export type FeishuChannelRequest = typeof channelRequestJson;
/** Only a trusted platform router may attest this exact cross-scope mapping,
 * after checking the bound actor and this application's delivery permission.
 * It is never accepted from a delivery body or interpreted as a wildcard. */
export interface FeishuPlatformCredentialBinding {
  credentialTenantId: '';
  deliveryTenantId: string;
  provider: 'feishu';
  appId: string;
}
/** The trusted host binds installation, actor, selected destination/message,
 * current domain permissions and the original execution/outbox receipt. It
 * supplies the existing authorized egress gateway, checks every token/send
 * request at actual dispatch, and owns gateway settlement/cleanup. The adapter
 * does not turn credential presence into permission or retry unknown effects. */
export type FeishuDeliveryAuthority = <T>(
  delivery: Readonly<OutboundDelivery & { messageId?: string }>,
  task: (
    request: FeishuChannelRequest,
    platformBinding?: FeishuPlatformCredentialBinding
  ) => Promise<T>
) => Promise<T>;

function assertFeishuDeliveryBinding(
  view: ChannelCredentialsView | null,
  delivery: OutboundDelivery,
  platformBinding?: FeishuPlatformCredentialBinding
): asserts view is ChannelCredentialsView {
  const platformMatches =
    view?.tenantId === '' &&
    platformBinding?.credentialTenantId === '' &&
    platformBinding.deliveryTenantId === delivery.tenantId &&
    platformBinding.provider === 'feishu' &&
    platformBinding.appId === delivery.accountId;
  if (
    !view ||
    view.provider !== 'feishu' ||
    delivery.provider !== 'feishu' ||
    !delivery.tenantId.trim() ||
    (view.tenantId !== delivery.tenantId && !platformMatches) ||
    view.appId !== delivery.accountId ||
    !view.appId.trim() ||
    !view.appSecret.trim()
  )
    throw new ChannelError(
      'channel_event_credentials',
      'Feishu delivery credentials do not match the selected application.'
    );
}

/** All generated cards use the current JSON 2.0 envelope and behaviors. */
export function renderFeishuCard(content: ChannelContent): FeishuCardV2 {
  content = validateChannelContent(content);
  if (content.type === 'card') {
    if (content.format !== 'feishu-card-2.0')
      throw new ChannelError('channel_outbound_invalid', 'Unsupported native card format.');
    return validateFeishuCardV2(content.card);
  }
  if (content.type === 'text') throw new Error('invalid_request');
  return validateFeishuCardV2({
    schema: '2.0',
    config: { update_multi: true },
    ...(content.type === 'genui'
      ? { header: { title: { tag: 'plain_text', content: content.title } } }
      : {}),
    body: {
      elements:
        content.type === 'markdown'
          ? [{ tag: 'markdown', content: content.text }]
          : [
              { tag: 'markdown', content: content.summary || content.title },
              {
                tag: 'button',
                type: 'primary',
                text: { tag: 'plain_text', content: '打开交互页面' },
                behaviors: [{ type: 'open_url', default_url: content.url }]
              }
            ]
    }
  });
}

export async function feishuTenantToken(
  credentials: { appId: string; appSecret: string },
  apiBase: string,
  request: FeishuChannelRequest
): Promise<string> {
  const result = await request(
    apiBase + '/open-apis/auth/v3/tenant_access_token/internal',
    jsonPost({ app_id: credentials.appId, app_secret: credentials.appSecret }),
    'token'
  );
  if (
    result['code'] !== 0 ||
    typeof result['tenant_access_token'] !== 'string' ||
    !result['tenant_access_token']
  )
    throw new ConfirmedDeliveryRejection('delivery_failed');
  return result['tenant_access_token'];
}

export function renderFeishuMessageParts(delivery: ChannelDeliveryBody, receiveId: string) {
  const text = deliveryText(delivery);
  const content = delivery.content;
  const card = (value: ChannelContent) => {
    const part = { msg_type: 'interactive', content: JSON.stringify(renderFeishuCard(value)) };
    if (Buffer.byteLength(JSON.stringify({ receive_id: receiveId, ...part })) > 30_000)
      throw new ChannelError('channel_outbound_invalid', 'Feishu card request exceeds 30 KB.');
    return part;
  };
  if (content?.type === 'card' || content?.type === 'genui') return [card(content)];
  const parts = splitChannelText(text, 12_000);
  if (content?.type !== 'markdown')
    return parts.map((part) => ({ msg_type: 'text', content: JSON.stringify({ text: part }) }));

  // Card JSON is itself a string in the request. A control byte can expand to seven bytes.
  return parts
    .flatMap((part) =>
      Buffer.byteLength(JSON.stringify(JSON.stringify(part))) > 27_000
        ? splitChannelText(part, 4_000)
        : [part]
    )
    .map((part) => card({ type: 'markdown', text: part }));
}

export async function sendFeishuMessage(
  credentials: { appId: string; appSecret: string },
  delivery: ChannelDeliveryBody,
  apiBase = 'https://open.feishu.cn',
  request: FeishuChannelRequest = channelRequestJson
): Promise<OutboundReceipt> {
  const destination = delivery.providerConversation.trim();
  const type = destination.startsWith('user:') ? 'open_id' : 'chat_id';
  const receiveId = destination.replace(/^(?:user:|chat:)/, '');
  if (!receiveId) throw new Error('invalid_request');
  const parts = renderFeishuMessageParts(delivery, receiveId);
  const token = await feishuTenantToken(credentials, apiBase, request);
  const messageIds: string[] = [];
  await sendChannelParts(parts, async (part) => {
    const result = await request(
      apiBase + '/open-apis/im/v1/messages?receive_id_type=' + type,
      jsonPost({ receive_id: receiveId, ...part }, { authorization: 'Bearer ' + token })
    );
    requireZeroCode(result, 'code');
    const data = result['data'] as { message_id?: unknown } | undefined;
    if (typeof data?.message_id !== 'string' || !data.message_id)
      throw new Error('delivery_failed');
    messageIds.push(data.message_id);
  });
  return { messageIds };
}

export async function updateFeishuCard(
  credentials: { appId: string; appSecret: string },
  messageId: string,
  content: ChannelContent,
  apiBase = 'https://open.feishu.cn',
  request: FeishuChannelRequest = channelRequestJson
): Promise<void> {
  if (!messageId.trim()) throw new Error('invalid_request');
  const card = renderFeishuCard(content);
  const token = await feishuTenantToken(credentials, apiBase, request);
  const result = await request(
    apiBase + '/open-apis/im/v1/messages/' + encodeURIComponent(messageId),
    {
      ...jsonPost({ content: JSON.stringify(card) }, { authorization: 'Bearer ' + token }),
      method: 'PATCH'
    }
  );
  requireZeroCode(result, 'code');
}

export function createFeishuChannelAdapter(options: FeishuChannelAdapterOptions): ChannelAdapter {
  const { credentials } = options;
  async function deliver<T>(
    input: OutboundDelivery & { messageId?: string },
    work: (
      view: ChannelCredentialsView,
      delivery: OutboundDelivery & { messageId?: string },
      request: FeishuChannelRequest
    ) => Promise<T>
  ): Promise<T> {
    // Capture before any credential lookup yields. Neither the original object
    // nor an authority callback can retarget the request after it was selected.
    const selected = structuredClone(input);
    const check = await options.captureInstallation?.(selected.tenantId);
    const resolved = await credentials.resolve('feishu');
    const view = resolved ? { ...resolved } : null;
    const send = async (
      request: FeishuChannelRequest,
      platform?: FeishuPlatformCredentialBinding
    ) => {
      const platformBinding = platform ? { ...platform } : undefined;
      assertFeishuDeliveryBinding(view, selected, platformBinding);
      return work(view, selected, async (url, init, phase) => {
        const current = await credentials.resolve('feishu');
        assertFeishuDeliveryBinding(current, selected, platformBinding);
        if (current.appSecret !== view.appSecret)
          throw new ChannelError(
            'channel_event_credentials',
            'Feishu delivery credentials changed.'
          );
        await check?.();
        return request(url, init, phase);
      });
    };
    return options.withDelivery
      ? options.withDelivery(structuredClone(selected), send)
      : send(channelRequestJson);
  }
  return {
    provider: 'feishu',
    application: feishuMessagingApplication,
    capabilities: feishuMessagingApplication.capabilities,
    sender: {
      async update(delivery) {
        await deliver(delivery, async (view, selected, request) => {
          if (!selected.content || !selected.messageId) throw new Error('invalid_request');
          await updateFeishuCard(
            view,
            selected.messageId,
            selected.content,
            options.apiBase,
            request
          );
        });
      },
      async send(delivery) {
        return deliver(delivery, (view, selected, request) =>
          sendFeishuMessage(view, selected, options.apiBase, request)
        );
      }
    },
    decoder: {
      async decode(
        _hostname: string,
        headers: ChannelEventHeaders,
        body: Buffer
      ): Promise<ChannelDecodeOutcome> {
        headers = applicationEventHeaders(headers, feishuMessagingApplication.webhook);
        const view = await credentials.resolve('feishu');
        if (view === null)
          throw new ChannelError(
            'channel_event_credentials',
            'Feishu channel credentials are not configured.'
          );
        // Legacy webhook activation requires verification material: a row
        // with neither token nor encrypt key fails closed, exactly as the
        // Go plugin's activation-time 400.
        if (view.verificationToken.trim() === '' && view.encryptKey.trim() === '')
          throw new ChannelError(
            'channel_event_credentials',
            'Feishu channel credentials carry no verification material.'
          );
        const outcome = decodeFeishuEvent(
          {
            appId: view.appId,
            verificationToken: view.verificationToken,
            encryptKey: view.encryptKey,
            botOpenId: view.botOpenId,
            groupMentions: view.groupMentions,
            timestampWindowSec: view.timestampWindowSec
          },
          headers,
          body,
          new Date()
        );
        if (
          outcome.interaction &&
          outcome.interaction.action !== 'knowledge.off' &&
          !view.appSecret.trim()
        )
          throw new ChannelError(
            'channel_event_credentials',
            'Feishu delivery credentials unavailable.'
          );
        await options.captureInstallation?.(view.tenantId);
        return outcome;
      }
    }
  };
}

/** No default transport for new installation-bound use. Registration/routing is
 * owned by the application composition root and remains separate. */
export function createInstalledFeishuChannelAdapter(
  options: FeishuChannelAdapterOptions & { withDelivery: FeishuDeliveryAuthority }
): ChannelAdapter {
  if (typeof options.withDelivery !== 'function')
    throw new Error('feishu_delivery_authority_required');
  return createFeishuChannelAdapter(options);
}
