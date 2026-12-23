import { sha256Hex } from '@keeco/contracts/sha256';
import type { SessionEvent } from '@keeco/harness/runtime/session';

type Fields = Record<string, unknown>;
/** Points at the message block that already holds this content. */
interface BlockReference {
  readonly $content: number;
  readonly digest: string;
  /** The delta lengths whose concatenation is the content. */
  readonly lengths?: readonly number[];
}

const reference = (value: unknown): value is BlockReference =>
  !!value && typeof value === 'object' && Number.isInteger((value as Fields)['$content']);

/** One text per value: a JSON column may return an object's keys in another order. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );

/** The text a streamed run builds up in a finished block. */
const runText = (block: Fields | undefined): unknown =>
  block?.['type'] === 'tool-call' ? block['arguments'] : block?.['text'];

const runField = (record: Fields): 'texts' | 'args' | undefined =>
  record['type'] === 'text-chunks' || record['type'] === 'reasoning-chunks'
    ? 'texts'
    : record['type'] === 'tool-call-chunks'
      ? 'args'
      : undefined;

function rewriteStream(
  event: SessionEvent,
  rewrite: (record: Fields, content: readonly Fields[]) => Fields
): unknown {
  if (event.type !== 'assistant/message' || !Array.isArray(event.data.stream)) return event;
  const content = event.data.message.content as unknown as readonly Fields[];
  return {
    ...event,
    data: {
      ...event.data,
      stream: event.data.stream.map((record) => rewrite(record as unknown as Fields, content))
    }
  };
}

/** Stores an event. A message's stream refers to the message for the content they share. */
export function encodeSessionEvent(event: SessionEvent): string {
  return JSON.stringify(
    rewriteStream(event, (record, content) => {
      const field = runField(record);
      if (field) {
        const parts = record[field] as readonly string[];
        const text = parts.join('');
        const at = text ? content.findIndex((block) => runText(block) === text) : -1;
        if (at < 0) return record;
        return {
          ...record,
          [field]: {
            $content: at,
            digest: sha256Hex(text),
            lengths: parts.map((part) => part.length)
          }
        };
      }
      const chunk = record['chunk'] as Fields | undefined;
      if (chunk?.['type'] !== 'block-end') return record;
      const block = stable(chunk['block']);
      const at = content.findIndex((candidate) => stable(candidate) === block);
      if (at < 0) return record;
      return {
        ...record,
        chunk: { ...chunk, block: { $content: at, digest: sha256Hex(block) } }
      };
    })
  );
}

/**
 * Restores a stored event. Content that no longer matches its digest is left out of the stream,
 * so comparing the stream with the message still exposes a changed message.
 */
export function decodeSessionEvent(stored: string): SessionEvent {
  const event = JSON.parse(stored) as SessionEvent;
  return rewriteStream(event, (record, content) => {
    const field = runField(record);
    const run = field && record[field];
    if (reference(run)) {
      const text = runText(content[run.$content]);
      if (typeof text !== 'string' || sha256Hex(text) !== run.digest)
        return { ...record, [field!]: (run.lengths ?? []).map(() => '') };
      let from = 0;
      return {
        ...record,
        [field!]: (run.lengths ?? []).map((length) => text.slice(from, (from += length)))
      };
    }
    const chunk = record['chunk'] as Fields | undefined;
    const block = chunk?.['block'];
    if (!reference(block)) return record;
    const original = content[block.$content];
    return {
      ...record,
      chunk: {
        ...chunk,
        block:
          original && sha256Hex(stable(original)) === block.digest
            ? original
            : { type: 'text', text: '' }
      }
    };
  }) as SessionEvent;
}
