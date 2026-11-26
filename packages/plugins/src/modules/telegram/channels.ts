import { telegramAccountId } from './account.js';
import { withChannelDelivery } from '@keeco/channels';
import { applicationEventHeaders } from '@keeco/channels';
import { telegramMessagingApplication } from './messaging.js';
import { timingSafeEqual } from 'node:crypto';
import {
  ChannelError,
  ConfirmedDeliveryRejection,
  splitChannelText,
  parseChannelInput,
  type ChannelAdapter,
  type ChannelCredentialsReader,
  type ChannelDecodeOutcome,
  type ChannelEventHeaders,
  type OutboundDelivery
} from '@keeco/channels';
import {
  channelRequestJson,
  deliveryText,
  jsonPost,
  sendChannelParts,
  type ChannelDeliveryBody
} from '@keeco/channels/delivery';

/**
 * Telegram bot channel adapter (P19 batch 39) — a fidelity port of the legacy
 * Go `plugins/builtin/channel/telegram` (handleDecode / handleSend). The
 * Telegram callback contract:
 *
 *  - the adapter requires the independently configured setWebhook secret_token
 *    through X-Telegram-Bot-Api-Secret-Token, mapped to headers.signature by
 *    the original route. Authentication precedes JSON and binding admission;
 *  - the harness framed the update JSON base64; the host seam hands over the
 *    raw callback bytes, so the base64 layer is transport framing and drops
 *    out (the decoded bytes are identical);
 *  - update JSON: update_id + message{from{id, is_bot}, chat{id, type},
 *    text}; unparseable JSON, a non-object document (Go unmarshal error), a
 *    missing message/from/chat or a bot sender all answer
 *    ignored "unsupported_update" (a JSON `null` document unmarshals to the
 *    zero struct in Go — same ignored outcome);
 *  - binding command `/^\/start(?:@\S+)?\s+([0-9a-fA-F]{4,16})$/` is checked
 *    BEFORE the group/private policy, so a binding code works in group chats
 *    too (legacy order); it returns the legacy binding descriptor — the host
 *    surface reports it bounded (P01 gap), never acknowledged as bound;
 *  - non-private chats without a binding code answer ignored
 *    "group_requires_mention"; empty text answers ignored "empty_message";
 *  - messages use a stable public bot identity, providerTenantId
 *    "telegram", and exact integer update/chat/user references;
 *  - send: POST {apiBase}/bot{token}/sendMessage with JSON {chat_id, text};
 *    any transport error or status >= 300 is delivery_failed; empty
 *    text/conversation is invalid_request and never delivered.
 *
 * Credentials come from the database plane: app_id = BotToken (kept only in the credential service), verification_token = setWebhook's
 * independent secret_token. Sending requires only BotToken. apiBase is injectable for tests;
 * production defaults to https://api.telegram.org exactly as legacy. No new
 * migration: the existing channel_credentials columns cover the full legacy
 * credential material.
 */

const DEFAULT_API_BASE = 'https://api.telegram.org';
const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{1,256}$/;

/** Legacy startPattern: `^/start(?:@\S+)?\s+([0-9a-fA-F]{4,16})$`. */
const BINDING_PATTERN = /^\/start(?:@\S+)?\s+([0-9a-fA-F]{4,16})$/;

const BINDING_ACKNOWLEDGE_TEXT = '绑定成功，现在可以直接发消息与我对话了。';

export interface TelegramUpdate {
  readonly updateId: number;
  readonly message: {
    readonly from: { readonly id: number; readonly isBot: boolean } | null;
    readonly chat: { readonly id: number; readonly type: string } | null;
    readonly text: string;
  } | null;
}

function int64(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/**
 * Parse exact protocol integers without rounding external references. Empty
 * updates remain ignored; an actual message requires its original update_id.
 */
export function parseTelegramUpdate(body: Buffer): TelegramUpdate {
  let document: unknown;
  try {
    document = JSON.parse(body.toString('utf8'));
  } catch {
    throw new ChannelError('channel_invalid', 'Telegram update body is not valid JSON.');
  }
  if (document === null) return { updateId: 0, message: null };
  if (typeof document !== 'object' || Array.isArray(document))
    throw new ChannelError('channel_invalid', 'Telegram update body is not an object.');
  const record = document as Record<string, unknown>;
  const updateId = int64(record['update_id']);
  if (updateId === null && record['update_id'] !== undefined)
    throw new ChannelError('channel_invalid', 'Telegram update_id is not a safe integer.');
  const rawMessage = record['message'];
  if (rawMessage === undefined || rawMessage === null)
    return { updateId: updateId ?? 0, message: null };
  if (updateId === null)
    throw new ChannelError('channel_invalid', 'Telegram message update_id is missing.');
  if (typeof rawMessage !== 'object' || Array.isArray(rawMessage))
    throw new ChannelError('channel_invalid', 'Telegram message is not an object.');
  const messageRecord = rawMessage as Record<string, unknown>;
  const rawFrom = messageRecord['from'];
  let from: { id: number; isBot: boolean } | null = null;
  if (rawFrom !== undefined && rawFrom !== null) {
    if (typeof rawFrom !== 'object' || Array.isArray(rawFrom))
      throw new ChannelError('channel_invalid', 'Telegram message from is not an object.');
    const fromRecord = rawFrom as Record<string, unknown>;
    const id = int64(fromRecord['id']);
    if (id === null)
      throw new ChannelError('channel_invalid', 'Telegram message from id is not a safe integer.');
    from = { id, isBot: fromRecord['is_bot'] === true };
  }
  const rawChat = messageRecord['chat'];
  let chat: { id: number; type: string } | null;
  chat = null;
  if (rawChat !== undefined && rawChat !== null) {
    if (typeof rawChat !== 'object' || Array.isArray(rawChat))
      throw new ChannelError('channel_invalid', 'Telegram message chat is not an object.');
    const chatRecord = rawChat as Record<string, unknown>;
    const id = int64(chatRecord['id']);
    if (id === null)
      throw new ChannelError('channel_invalid', 'Telegram message chat id is not a safe integer.');
    chat = { id, type: typeof chatRecord['type'] === 'string' ? chatRecord['type'] : '' };
  }
  const text = typeof messageRecord['text'] === 'string' ? messageRecord['text'] : '';
  return { updateId, message: { from, chat, text } };
}

/** Normalize an already authenticated update into ignored / binding / message.
 * Network ingress must use the adapter's authenticated decoder below.
 */
export function decodeTelegramEvent(
  botToken: string,
  body: Buffer,
  options: { groupMentions?: boolean; botUsername?: string } = {}
): ChannelDecodeOutcome {
  if (body.length === 0)
    throw new ChannelError('channel_invalid', 'Telegram update body is empty.');
  const update = parseTelegramUpdate(body);
  const message = update.message;
  if (message === null || message.from === null || message.from.isBot || message.chat === null)
    return { ignored: 'unsupported_update' };
  const userId = String(message.from.id);
  const conversation = String(message.chat.id);
  let text = message.text.trim();
  const account = telegramAccountId(botToken);
  const match = BINDING_PATTERN.exec(text);
  if (match !== null)
    return {
      binding: {
        providerUserId: userId,
        providerTenantId: 'telegram',
        code: match[1]!,
        acknowledgeText: BINDING_ACKNOWLEDGE_TEXT,
        providerConversation: conversation
      }
    };
  if (message.chat.type !== 'private') {
    const username = options.botUsername?.replace(/^@/, '') ?? '';
    if (!options.groupMentions || !username || !['group', 'supergroup'].includes(message.chat.type))
      return { ignored: 'group_requires_mention' };
    const input = parseChannelInput(text);
    if (input.type === 'command' && input.target?.toLowerCase() === username.toLowerCase()) {
      text = `/${input.name}${input.arguments ? ` ${input.arguments}` : ''}`;
    } else {
      const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mention = new RegExp(`(^|\\s)@${escaped}(?=\\s|$)`, 'i');
      if (!mention.test(text)) return { ignored: 'group_requires_mention' };
      text = text.replace(mention, '$1').trim();
    }
  }
  if (text === '') return { ignored: 'empty_message' };
  return {
    message: {
      provider: 'telegram',
      accountId: account,
      providerTenantId: 'telegram',
      providerEventId: String(update.updateId),
      providerConversation: conversation,
      providerUserId: userId,
      text
    }
  };
}

/** Legacy handleSend: bot{token}/sendMessage, {chat_id, text}, >=300 fails. */
export async function sendTelegramMessage(
  botToken: string,
  delivery: ChannelDeliveryBody,
  apiBase: string = DEFAULT_API_BASE
): Promise<void> {
  const chatId = delivery.providerConversation.trim();
  const text = deliveryText(delivery);
  if (text === '' || chatId === '') throw new Error('invalid_request');
  const token = botToken.trim();
  const base = apiBase.trim() === '' ? DEFAULT_API_BASE : apiBase.trim();
  const parts = splitChannelText(text, 4000);
  let index = 0;
  await sendChannelParts(parts, async (part) => {
    index += 1;
    const result = await channelRequestJson(
      `${base}/bot${token}/sendMessage`,
      jsonPost({
        chat_id: chatId,
        text: part,
        ...(delivery.content?.type === 'genui' && index === parts.length
          ? {
              reply_markup: {
                inline_keyboard: [[{ text: '打开交互页面', url: delivery.content.url }]]
              }
            }
          : {})
      })
    );
    if (result['ok'] === false) throw new ConfirmedDeliveryRejection('delivery_failed');
    if (result['ok'] !== true) throw new Error('delivery_failed');
  });
}

export interface TelegramChannelAdapterOptions {
  credentials: ChannelCredentialsReader;
  /** Test seam: overrides the legacy default https://api.telegram.org. */
  apiBase?: string;
}

export function createTelegramChannelAdapter(
  options: TelegramChannelAdapterOptions
): ChannelAdapter {
  const { credentials } = options;
  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const decoder: {
    decode(
      hostname: string,
      headers: ChannelEventHeaders,
      body: Buffer
    ): Promise<ChannelDecodeOutcome>;
  } = {
    async decode(_hostname: string, headers: ChannelEventHeaders, body: Buffer) {
      headers = applicationEventHeaders(headers, telegramMessagingApplication.webhook);
      const view = await credentials.resolve('telegram');
      if (!view || !view.appId.trim())
        throw new ChannelError(
          'channel_event_credentials',
          'Telegram channel credentials are incomplete.'
        );
      // Read the current secret on every callback so rotation immediately
      // invalidates the previous value. No bot-token/query/body fallback.
      const secret = view.verificationToken;
      if (typeof secret !== 'string' || !WEBHOOK_SECRET.test(secret))
        throw new ChannelError(
          'channel_event_credentials',
          'Telegram webhook secret is missing or invalid.'
        );
      const expected = Buffer.from(secret, 'utf8');
      const supplied =
        typeof headers.signature === 'string'
          ? Buffer.from(headers.signature, 'utf8')
          : Buffer.alloc(0);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        throw new ChannelError(
          'channel_event_unauthorized',
          'Telegram webhook secret verification failed.'
        );
      return decodeTelegramEvent(view.appId, body, {
        groupMentions: view.groupMentions,
        botUsername: view.botOpenId
      });
    }
    // No verifier: the legacy plugin has no URL-verification surface, so the
    // admin-console echo route stays 404 channel_not_registered for
    // telegram — registering a fake verifier would widen the admitted set.
  };
  return {
    provider: 'telegram',
    application: telegramMessagingApplication,
    capabilities: telegramMessagingApplication.capabilities,
    decoder,
    sender: {
      async send(delivery: OutboundDelivery): Promise<void> {
        return withChannelDelivery(
          'telegram',
          credentials,
          delivery,
          (view, selected) => sendTelegramMessage(view.appId, selected, apiBase),
          (view) => telegramAccountId(view.appId)
        );
      }
    }
  };
}
