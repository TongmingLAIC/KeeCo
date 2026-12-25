/** The request of a session with a fixed tool list, before its calls are encoded. */
import type { DriverTranscriptEntry, ModelGenerateRequest } from '@keeco/agent-runtime';
import { readHistoryTranscript } from '@keeco/agent-runtime';
import type { GenerateOptions } from '@keeco/harness/runtime/types';
import { interruptedReplies, mapMessage, UnsupportedContentError } from './message-mapping.js';
import { arrangeMessages, missingDefinitions } from './wire-messages.js';
import type { WireTools } from './wire.js';

export type MappingInput = Pick<
  GenerateOptions,
  'provider' | 'model' | 'messages' | 'tools' | 'system'
>;

export interface MappedRequest {
  transcript: DriverTranscriptEntry[];
  tools: ModelGenerateRequest['tools'];
  instructions: string[];
  history?: { text: string; entries: DriverTranscriptEntry[] } | undefined;
  previousOutputTokens?: number | undefined;
}

/** Earlier turns, and the host's additions that belong beside the current input. */
export interface SessionHistory {
  entries: DriverTranscriptEntry[];
  /** Files and references that came with the current input. */
  materials: readonly DriverTranscriptEntry[];
  /** Facts the host states for this turn only. */
  facts: readonly DriverTranscriptEntry[];
}

export interface TurnPart {
  readonly message: GenerateOptions['messages'][number];
  readonly entries: DriverTranscriptEntry[];
  /** Tools that became callable here. */
  readonly added: readonly string[];
}

export interface SessionTurn {
  transcript: DriverTranscriptEntry[];
  /** Entries at the end that the next request does not repeat in place. */
  changing: number;
  /** Entries after the host's own text. */
  afterHost: number;
}

export const isInput = ({ role, source }: GenerateOptions['messages'][number]) =>
  role === 'user' && source?.kind === 'user';

export function sessionTurnParts(options: MappingInput) {
  const { interrupted, previousOutputTokens } = interruptedReplies(options.messages);
  const arranged = arrangeMessages(options.messages, interrupted);
  const instructions = options.system === undefined ? [] : [options.system];
  const removed = new Set<string>();
  const parts = arranged.messages.map((message): TurnPart => {
    if (message.role !== 'developer')
      return {
        message,
        entries: mapMessage(message, options, interrupted, instructions),
        added: []
      };
    const added: string[] = [];
    const ended: string[] = [];
    for (const block of message.content) {
      if (block.type === 'tool-addition') added.push(block.toolName);
      else if (block.type === 'tool-removal') ended.push(block.toolName);
      else throw new UnsupportedContentError(block.type, 'developer');
    }
    const restored = added.filter((name) => removed.delete(name));
    for (const name of ended) removed.add(name);
    const notes = [
      ...(ended.length ? [`Tools no longer available: ${ended.join(', ')}.`] : []),
      ...(restored.length ? [`Tools available again: ${restored.join(', ')}.`] : [])
    ];
    return {
      message,
      added,
      entries: notes.length ? [{ role: 'user', content: notes.join('\n') }] : []
    };
  });
  const later = new Set(parts.flatMap((part) => part.added));
  return {
    arranged,
    interrupted,
    instructions,
    previousOutputTokens,
    parts,
    initial: (options.tools ?? []).flatMap((tool) =>
      tool.deferLoading === true && !later.has(tool.name) ? [tool.name] : []
    )
  };
}

/** Parts with the definitions that neither the history nor an earlier part holds. The first
 * element carries those callable from the start. */
export function turnEntries(
  turn: { parts: readonly TurnPart[]; initial: readonly string[] },
  tools: GenerateOptions['tools'],
  history: readonly DriverTranscriptEntry[]
): DriverTranscriptEntry[][] {
  const held = [history];
  const define = (names: readonly string[], entries: readonly DriverTranscriptEntry[]) => {
    const next = [...missingDefinitions(names, tools, held), ...entries];
    held.push(next);
    return next;
  };
  return [define(turn.initial, []), ...turn.parts.map((part) => define(part.added, part.entries))];
}

export function mapSessionRequest(
  options: MappingInput,
  wire: WireTools
): MappedRequest & {
  /** Host facts that go before the history. */
  standing?: string;
  live(history: SessionHistory): SessionTurn;
} {
  const { arranged, instructions, previousOutputTokens, ...turn } = sessionTurnParts(options);
  return {
    transcript: [],
    previousOutputTokens,
    instructions,
    tools: wire.offered,
    ...(arranged.standing ? { standing: arranged.standing } : {}),
    ...(arranged.history === undefined
      ? {}
      : { history: { text: arranged.history, entries: readHistoryTranscript(arranged.history) } }),
    live({ entries, materials, facts }) {
      const input = turn.parts.findIndex((part) => isInput(part.message));
      const parts = turn.parts.map((part, index) =>
        index === input ? { ...part, entries: [...part.entries, ...materials] } : part
      );
      const [before, ...mapped] = turnEntries({ ...turn, parts }, options.tools, entries);
      const count = (from: number) => mapped.slice(from).flat().length;
      return {
        transcript: [
          ...before!,
          ...(input < 0 ? materials : []),
          ...mapped.slice(0, arranged.changing).flat(),
          ...facts,
          ...mapped.slice(arranged.changing).flat()
        ],
        changing: count(arranged.changing) + facts.length,
        afterHost: count(arranged.resumes)
      };
    }
  };
}
