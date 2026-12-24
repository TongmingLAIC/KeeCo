import { expect, it } from 'vitest';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import {
  decodeSessionEvent,
  encodeSessionEvent
} from '../packages/plugin-platform/src/session-event-codec.js';

const text = 'A long answer. '.repeat(20);
const args = JSON.stringify({ path: 'a.txt', content: 'x'.repeat(200) });
const call = { type: 'tool-call', id: 'call', name: 'write', arguments: args };
const event = {
  seq: 1,
  type: 'assistant/message',
  data: {
    message: { role: 'assistant', content: [{ type: 'text', text }, call] },
    stream: [
      { type: 'text-chunks', index: 0, texts: [text.slice(0, 7), text.slice(7)] },
      { type: 'chunk', chunk: { type: 'block-end', index: 0, block: { type: 'text', text } } },
      { type: 'tool-call-chunks', index: 1, args: [args.slice(0, 30), '', args.slice(30)] },
      { type: 'chunk', chunk: { type: 'block-end', index: 1, block: call } },
      { type: 'text-chunks', index: 2, texts: ['Not in the message'] }
    ]
  }
} as unknown as SessionEvent;

it('stores streamed content once and restores the exact event', () => {
  const stored = encodeSessionEvent(event);
  expect(decodeSessionEvent(stored)).toEqual(event);
  expect(stored.split(text)).toHaveLength(2);
  expect(decodeSessionEvent(JSON.stringify(event))).toEqual(event);
});

it('does not carry a changed message into its stream', () => {
  const stored = JSON.parse(encodeSessionEvent(event));
  stored.data.message.content[0].text = 'Changed';
  const { stream } = decodeSessionEvent(JSON.stringify(stored)).data as unknown as {
    stream: { texts: string[]; chunk: { block: unknown } }[];
  };
  expect(stream[0]!.texts).toEqual(['', '']);
  expect(stream[1]!.chunk.block).toEqual({ type: 'text', text: '' });
});
