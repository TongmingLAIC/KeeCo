import { withChannelDelivery } from '@keeco/channels';
import { applicationEventHeaders } from '@keeco/channels';
import { dingtalkMessagingApplication } from './messaging.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ChannelError,
  ConfirmedDeliveryRejection,
  splitChannelText,
  type ChannelAdapter,
  type ChannelCredentialsReader,
  type ChannelDecodeOutcome,
  type ChannelEventHeaders
} from '@keeco/channels';
import {
  channelRequestJson,
  deliveryText,
  jsonPost,
  sendChannelParts,
  type ChannelDeliveryBody
} from '@keeco/channels/delivery';

const DEFAULT_API_BASE = 'https://api.dingtalk.com';

export interface DingtalkCredentials {
  readonly appId: string;
  readonly appSecret: string;
  readonly robotCode: string;
}

/** HTTP robot callback. Stream transport can feed the same normalizer after
 * authenticating its connection; it must not bypass webhook verification. */
export function decodeDingtalkEvent(
  credentials: DingtalkCredentials,
  headers: ChannelEventHeaders,
  body: Buffer,
  now = Date.now()
): ChannelDecodeOutcome {
  const timestamp = Number(headers.timestamp);
  const expected = createHmac('sha256', credentials.appSecret)
    .update(`${headers.timestamp}\n${credentials.appSecret}`)
    .digest('base64');
  const supplied = headers.signature;
  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(now - timestamp) > 3_600_000 ||
    Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
    !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  )
    throw new ChannelError('channel_event_unauthorized', 'DingTalk callback verification failed.');
  let event: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    event = parsed as Record<string, unknown>;
  } catch {
    throw new ChannelError('channel_invalid', 'DingTalk callback is not an object.');
  }
  const str = (key: string) =>
    typeof event[key] === 'string' ? (event[key] as string).trim() : '';
  if (str('robotCode') !== credentials.robotCode)
    throw new ChannelError('channel_event_unauthorized', 'DingTalk robot identity mismatch.');
  if (str('msgtype') !== 'text') return { ignored: 'unsupported_message_type' };
  const rawText = event['text'];
  const text =
    rawText &&
    typeof rawText === 'object' &&
    'content' in rawText &&
    typeof rawText.content === 'string'
      ? rawText.content.trim()
      : '';
  if (!text) return { ignored: 'empty_message' };
  const type = str('conversationType');
  if (type !== '1' && type !== '2') return { ignored: 'unsupported_conversation' };
  if (type === '2' && event['isInAtList'] !== true) return { ignored: 'bot_not_mentioned' };
  // staff IDs are the identities accepted by the proactive oToMessages API.
  // Never mistake senderId's encrypted identity for a staff ID.
  const userId = str('senderStaffId');
  const tenantId = str('senderCorpId') || str('chatbotCorpId');
  const eventId = str('msgId');
  const conversation = type === '2' ? str('conversationId') : userId;
  if (!userId || !tenantId || !eventId || !conversation)
    throw new ChannelError(
      'channel_invalid',
      'DingTalk message is missing routable identity fields.'
    );
  const binding = /^(?:绑定|bind|\/start)\s+([0-9a-fA-F]{4,16})$/.exec(text);
  if (binding)
    return {
      binding: {
        providerUserId: userId,
        providerTenantId: tenantId,
        code: binding[1]!,
        acknowledgeText: '绑定成功，现在可以直接发消息与我对话了。',
        providerConversation: `${type === '2' ? 'cid' : 'staff'}:${conversation}`
      }
    };
  return {
    message: {
      provider: 'dingtalk',
      accountId: credentials.appId,
      providerTenantId: tenantId,
      providerEventId: eventId,
      providerUserId: userId,
      providerConversation: `${type === '2' ? 'cid' : 'staff'}:${conversation}`,
      text
    }
  };
}

/** One token acquisition per reply; the durable outbox alone owns retries. */
export async function sendDingtalkMessage(
  credentials: DingtalkCredentials,
  delivery: ChannelDeliveryBody,
  apiBase: string = DEFAULT_API_BASE
): Promise<void> {
  const text = deliveryText(delivery);
  const conversation = delivery.providerConversation.trim();
  const group = conversation.startsWith('cid:');
  const target = conversation.replace(/^(?:cid:|staff:)/, '');
  if (!target) throw new Error('invalid_request');
  const token = await channelRequestJson(
    `${apiBase}/v1.0/oauth2/accessToken`,
    jsonPost({ appKey: credentials.appId, appSecret: credentials.appSecret }),
    'token'
  );
  if (typeof token['accessToken'] !== 'string' || !token['accessToken'])
    throw new ConfirmedDeliveryRejection('delivery_failed');
  await sendChannelParts(splitChannelText(text, 4000), async (part) => {
    const markdown = delivery.content?.type === 'markdown';
    const result = await channelRequestJson(
      `${apiBase}/v1.0/robot/${group ? 'groupMessages/send' : 'oToMessages/batchSend'}`,
      jsonPost(
        {
          robotCode: credentials.robotCode,
          msgKey: markdown ? 'sampleMarkdown' : 'sampleText',
          msgParam: JSON.stringify(markdown ? { title: 'KeeCo', text: part } : { content: part }),
          ...(group ? { openConversationId: target } : { userIds: [target] })
        },
        { 'x-acs-dingtalk-access-token': token['accessToken'] as string }
      )
    );
    // v1.0 success is a processQueryKey, not the legacy {code: 0} envelope.
    if (
      (result['code'] !== undefined && result['code'] !== 0) ||
      (Array.isArray(result['invalidStaffIdList']) && result['invalidStaffIdList'].length > 0) ||
      (Array.isArray(result['flowControlledStaffIdList']) &&
        result['flowControlledStaffIdList'].length > 0)
    )
      throw new ConfirmedDeliveryRejection('delivery_failed');
    if (typeof result['processQueryKey'] !== 'string' || !result['processQueryKey'])
      throw new Error('delivery_failed');
  });
}

export interface DingtalkChannelAdapterOptions {
  credentials: ChannelCredentialsReader;
  apiBase?: string;
}

export function createDingtalkChannelAdapter(
  options: DingtalkChannelAdapterOptions
): ChannelAdapter {
  const resolve = async (): Promise<DingtalkCredentials> => {
    const view = await options.credentials.resolve('dingtalk');
    if (!view || !view.appId.trim() || !view.appSecret.trim() || !view.botOpenId.trim())
      throw new ChannelError(
        'channel_event_credentials',
        'DingTalk channel credentials are incomplete.'
      );
    return { appId: view.appId, appSecret: view.appSecret, robotCode: view.botOpenId };
  };
  return {
    provider: 'dingtalk',
    application: dingtalkMessagingApplication,
    capabilities: dingtalkMessagingApplication.capabilities,
    decoder: {
      async decode(_hostname, headers, body) {
        headers = applicationEventHeaders(headers, dingtalkMessagingApplication.webhook);
        return decodeDingtalkEvent(await resolve(), headers, body);
      }
    },
    sender: {
      async send(delivery) {
        return withChannelDelivery('dingtalk', options.credentials, delivery, (view, selected) =>
          sendDingtalkMessage(
            { appId: view.appId, appSecret: view.appSecret, robotCode: view.botOpenId },
            selected,
            options.apiBase
          )
        );
      }
    }
  };
}
