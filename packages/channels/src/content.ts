import { ChannelError } from './types.js';

export const MAX_CHANNEL_TEXT_LENGTH = 32 * 1024;

/** Transport content, independent of a provider's card JSON. GenUI remains a
 * Session surface: the link opens its existing authenticated renderer. */
export type ChannelContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'markdown'; readonly text: string }
  | {
      readonly type: 'card';
      readonly format: string;
      readonly card: Readonly<Record<string, unknown>>;
      readonly fallbackText: string;
    }
  | {
      readonly type: 'genui';
      readonly sessionId: string;
      readonly surfaceId: string;
      readonly dataRevision: number;
      readonly title: string;
      readonly summary: string;
      readonly url: string;
    };

export type ChannelInput =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'command';
      readonly text: string;
      readonly name: string;
      readonly arguments: string;
      readonly target?: string;
    };

/** Recognition only; a command grants no additional execution authority. */
export function parseChannelInput(text: string): ChannelInput {
  const normalized = text.trim();
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,63})(?:@([a-zA-Z0-9_]{1,64}))?(?:\s+([\s\S]*))?$/.exec(
    normalized
  );
  if (!match) return { type: 'text', text: normalized };
  return {
    type: 'command',
    text: normalized,
    name: match[1]!.toLowerCase(),
    arguments: match[3]?.trim() ?? '',
    ...(match[2] ? { target: match[2] } : {})
  };
}

export interface ChannelCapabilities {
  readonly inbound: readonly ('text' | 'command')[];
  readonly outbound: readonly ChannelContent['type'][];
  readonly genui: 'link-card' | 'link-button' | 'text-link';
  /** Native actions are deliberately not advertised until bound to Session actions. */
  readonly nativeActions: false;
  readonly nativeCardFormats: readonly string[];
  readonly updateCard: boolean;
}

export function validateChannelContent(value: unknown): ChannelContent {
  const invalid = () => new ChannelError('channel_outbound_invalid', 'Invalid channel content.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const c = value as Record<string, unknown>;
  if (c['type'] === 'card') {
    if (
      typeof c['format'] !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(c['format']) ||
      typeof c['fallbackText'] !== 'string' ||
      !c['fallbackText'].trim() ||
      c['fallbackText'].length > MAX_CHANNEL_TEXT_LENGTH
    )
      throw invalid();
    return {
      type: 'card',
      format: c['format'],
      card: validateCardEnvelope(c['card']),
      fallbackText: c['fallbackText']
    };
  }
  if (c['type'] === 'text' || c['type'] === 'markdown') {
    if (
      typeof c['text'] !== 'string' ||
      !c['text'].trim() ||
      c['text'].length > MAX_CHANNEL_TEXT_LENGTH
    )
      throw invalid();
    return { type: c['type'], text: c['text'] };
  }
  if (c['type'] !== 'genui') throw invalid();
  for (const key of ['sessionId', 'surfaceId', 'title', 'url']) {
    if (
      typeof c[key] !== 'string' ||
      !(c[key] as string).trim() ||
      (c[key] as string).length > 2048
    )
      throw invalid();
  }
  if (
    typeof c['summary'] !== 'string' ||
    c['summary'].length > 8000 ||
    typeof c['dataRevision'] !== 'number' ||
    !Number.isSafeInteger(c['dataRevision']) ||
    c['dataRevision'] < 0
  )
    throw invalid();
  let url: URL;
  try {
    url = new URL(c['url'] as string);
  } catch {
    throw invalid();
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw invalid();
  return {
    type: 'genui',
    sessionId: c['sessionId'] as string,
    surfaceId: c['surfaceId'] as string,
    dataRevision: c['dataRevision'],
    title: c['title'] as string,
    summary: c['summary'],
    url: url.href
  };
}

export function channelContentText(content: ChannelContent): string {
  if (content.type === 'card') return content.fallbackText;
  return content.type === 'genui'
    ? [content.title, content.summary, content.url].filter(Boolean).join('\n\n')
    : content.text;
}

// A prefix outside valid legacy inbound text avoids guessing whether old JSON
// messages are envelopes. Existing durable text rows remain readable verbatim.
const PAYLOAD_PREFIX = '\0keeco-channel:1\n';
export function encodeChannelPayload(text: string, content?: ChannelContent): Buffer {
  if (!content) {
    if (!text.startsWith(PAYLOAD_PREFIX)) return Buffer.from(text, 'utf8');
    return Buffer.from(PAYLOAD_PREFIX + JSON.stringify({ text }), 'utf8');
  }
  return Buffer.from(
    PAYLOAD_PREFIX + JSON.stringify({ text, content: validateChannelContent(content) }),
    'utf8'
  );
}

export function decodeChannelPayload(payload: Buffer): { text: string; content?: ChannelContent } {
  const value = payload.toString('utf8');
  if (!value.startsWith(PAYLOAD_PREFIX)) return { text: value };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.slice(PAYLOAD_PREFIX.length));
  } catch {
    throw new Error('payload_unreadable');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !('text' in parsed) ||
    typeof parsed.text !== 'string'
  )
    throw new Error('payload_unreadable');
  if (!('content' in parsed) || parsed.content === undefined) {
    return { text: parsed.text };
  }
  return {
    text: parsed.text,
    content: validateChannelContent(parsed.content)
  };
}

/** Split on code points; never cut a UTF-8 sequence or silently truncate a reply. */
export function splitChannelText(text: string, maxBytes: number): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 4) throw new Error('invalid_request');
  const chunks: string[] = [];
  let chunk = '',
    bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += char;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function validateCardEnvelope(value: unknown): Readonly<Record<string, unknown>> {
  const invalid = () =>
    new ChannelError('channel_outbound_invalid', 'Invalid native card envelope.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  try {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > 28_000) throw invalid();
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw invalid();
  }
}
