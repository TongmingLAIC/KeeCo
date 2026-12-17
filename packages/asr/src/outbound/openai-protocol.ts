import type { AsrEvent } from '../types.js';
import { AsrProviderError, firstNonEmpty } from './queue.js';

/** Legacy ParseOpenAICompatibleMessage: [event, meaningful]. */
export function parseOpenAICompatibleMessage(data: string): [AsrEvent | null, boolean] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    return [{ kind: 'error', cause }, true];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [
      {
        kind: 'error',
        cause: new AsrProviderError('openai_compatible', 'malformed message payload')
      },
      true
    ];
  }
  const message = parsed as {
    type?: unknown;
    error?: { message?: string } | null;
    text?: string;
    transcript?: string;
    delta?: string;
  };
  if (message.type !== undefined && message.type !== null && typeof message.type !== 'string') {
    return [
      {
        kind: 'error',
        cause: new AsrProviderError('openai_compatible', 'malformed message type')
      },
      true
    ];
  }
  const eventType = (message.type ?? '').trim();
  if (eventType === '') return [null, false];
  if (eventType === 'error' || message.error != null) {
    const detail = message.error?.message ? message.error.message : 'upstream error';
    return [{ kind: 'error', cause: new AsrProviderError('openai_compatible', detail) }, true];
  }
  if (eventType.endsWith('.delta') || eventType.endsWith('.partial')) {
    return [
      { kind: 'partial', text: firstNonEmpty(message.delta, message.text, message.transcript) },
      true
    ];
  }
  if (
    eventType.endsWith('.done') ||
    eventType.endsWith('.completed') ||
    eventType.endsWith('.final')
  ) {
    return [
      { kind: 'final', text: firstNonEmpty(message.text, message.transcript, message.delta) },
      true
    ];
  }
  return [null, false];
}
