/**
 * Earlier turns the way their own requests ended.
 *
 * A provider reads the previous turn from its cache only when the new request begins
 * with the same text. The sealed sections of this Run decide what may appear: an
 * exchange is repeated only where every reply and result in it equals a section.
 */
import type { DriverTranscriptEntry, RunSessionContext } from '@keeco/agent-runtime';
import { sessionContextTranscript } from '@keeco/agent-runtime';
import {
  historyContentDigest,
  nativeToolReceiptLocator,
  requireDefaultAgentRuntimeDeepEqual
} from '@keeco/agent-runtime/portable';
import { projectToolUpdates } from '@keeco/harness/runtime/models';
import { toolFailureGuidance } from '@keeco/harness/runtime/tools';
import type { GenerateOptions } from '@keeco/harness/runtime/types';
import {
  isInput,
  sessionTurnParts,
  turnEntries,
  type SessionHistory,
  type TurnPart
} from './session-request.js';
import { toolDefinitionsText } from './wire.js';

/** The last request one Run sent to its model. */
export type RecordedRequest = Pick<GenerateOptions, 'messages' | 'tools' | 'toolHistory'>;

type Section = RunSessionContext['sections'][number] & {
  readonly runId?: string | null;
  /** Null for what the host adds to this Run only. */
  readonly sourceItemId?: string | null;
};

interface Receipt {
  runId: string;
  id: string;
  name: string;
  arguments: string;
  failed: boolean;
  /** What the call returned. Absent when it was more than text. */
  content?: string;
  /** What the host adds to a failure of this kind. */
  guidance?: string | undefined;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return record(value) ? value : undefined;
  } catch {
    return;
  }
}

function receiptOf(section: Section): Receipt | undefined {
  if (section.role !== 'notice') return;
  const wrapper = parsed(section.text);
  const trace = typeof wrapper?.trace === 'string' ? parsed(wrapper.trace) : wrapper?.trace;
  if (!record(trace) || !record(trace.invocation) || wrapper!.truncated === true) return;
  const { id, name, arguments: args } = trace.invocation;
  if (
    typeof trace.runId !== 'string' ||
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof args !== 'string'
  )
    return;
  const blocks = record(trace.result) ? trace.result.content : undefined;
  const texts =
    Array.isArray(blocks) && blocks.length
      ? blocks.map((block) => (record(block) && block.type === 'text' ? block.text : undefined))
      : [];
  return {
    runId: trace.runId,
    id,
    name,
    arguments: args,
    failed: trace.outcome !== 'succeeded',
    guidance:
      record(trace.result) && record(trace.result.error) && record(trace.result.error.info)
        ? toolFailureGuidance(trace.result.error.info as { name: string; code: string })
        : undefined,
    ...(texts.length && texts.every((text) => typeof text === 'string')
      ? { content: texts.join('') }
      : {})
  };
}

/** Providers may number calls per response. Only an id that is not a small number stays unique. */
const lasting = (id: string) => /^[\w-]{12,128}$/.test(id);

interface Row {
  readonly section: Section;
  /** The verified entries of this section, as the composer returned them. */
  readonly given: DriverTranscriptEntry[];
  /** The composer kept the section as it was. */
  readonly whole: boolean;
  readonly receipt?: Receipt;
}

/** Pair each section with its verified entries. Undefined when a policy rearranged them. */
function rowsOf(
  sections: readonly Section[],
  given: readonly DriverTranscriptEntry[]
): Row[] | undefined {
  const equal = requireDefaultAgentRuntimeDeepEqual();
  const rows: Row[] = [];
  let at = 0;
  for (const section of sections) {
    const expected = sessionContextTranscript([section]);
    const entries = given.slice(at, at + expected.length);
    const receipt = receiptOf(section);
    if (equal.deepStrictEqual(entries, expected)) {
      rows.push({ section, given: entries, whole: true, ...(receipt ? { receipt } : {}) });
      at += expected.length;
      continue;
    }
    const id = expected[0]?.toolCalls?.[0]?.id;
    const first = given[at];
    if (!id || !first) return;
    const count =
      first.toolCalls?.[0]?.id === id && given[at + 1]?.toolCallId === id
        ? 2
        : !first.toolCalls && first.role === 'assistant' && first.content.includes(id)
          ? 1
          : 0;
    if (!count) return;
    rows.push({ section, given: given.slice(at, at + count), whole: false });
    at += count;
  }
  return at === given.length ? rows : undefined;
}

/** The text a live request showed for this receipt, in full or as the host's view of it. */
function shows(content: string, receipt: Receipt): boolean {
  if (receipt.content === undefined) return false;
  const endings = ['', nativeToolReceiptLocator(receipt.id), receipt.guidance ?? ''];
  if (endings.some((ending) => content === receipt.content + ending)) return true;
  // A load carries the definitions it made callable.
  if (content.startsWith(`${receipt.content}\n\n${toolDefinitionsText([])}\n`)) return true;
  if (content.length >= receipt.content.length) return false;
  const view = parsed(content)?.historicalEvidence;
  const read = record(view) ? view.read : undefined;
  return (
    record(read) &&
    read.callId === `tool:${receipt.id}` &&
    read.expectedDigest === historyContentDigest(receipt.content)
  );
}

/** One section without its bookkeeping. */
function compact(
  { section, given, whole, receipt }: Row,
  used: Set<string>
): DriverTranscriptEntry[] {
  if (!whole) return given;
  const id =
    receipt && lasting(receipt.id) && !used.has(receipt.id)
      ? receipt.id
      : given[0]?.toolCalls?.[0]?.id;
  if (receipt?.content !== undefined && id) {
    used.add(id);
    const { name, arguments: args, content, failed } = receipt;
    return [
      { role: 'assistant' as const, content: '', toolCalls: [{ id, name, arguments: args }] },
      { role: 'tool' as const, toolCallId: id, ...(failed ? { isError: true } : {}), content }
    ];
  }
  if (section.role !== 'notice') return given;
  const notice = parsed(section.text);
  const conversation = record(notice?.conversation) ? notice.conversation : undefined;
  // The result of the call shows what was decided about it.
  if (conversation?.kind === 'decision') return [];
  if (conversation?.kind === 'run') {
    if (notice!.status === 'succeeded') return [];
    const failure = record(notice!.failure) ? notice!.failure.message : undefined;
    return [
      {
        role: 'assistant' as const,
        content: `Host record: this request ended as ${String(notice!.status)}.${
          typeof failure === 'string' ? ` ${failure}` : ''
        }`
      }
    ];
  }
  return given;
}

/** The model's own bookkeeping and listings, which have no section. */
const ownRecords = new Set(['agent.plan', 'agent.finish', 'agent.search']);
const hostText = new Set<string | undefined>(['host-recovery', 'tool-registry']);
const size = (entries: readonly DriverTranscriptEntry[]) => JSON.stringify(entries).length;

interface Replayed {
  readonly first: Row;
  readonly rows: ReadonlySet<Row>;
  /** Ids of its calls. */
  readonly ids: ReadonlySet<string>;
  readonly size: number;
  readonly entries: (history: readonly DriverTranscriptEntry[]) => DriverTranscriptEntry[];
}

/** The part of a recorded request that this Run's sections confirm. */
function replayTurn(
  runId: string,
  request: RecordedRequest,
  route: Pick<GenerateOptions, 'provider' | 'model'>,
  rows: readonly Row[],
  materialsOf: (row: Row) => readonly DriverTranscriptEntry[],
  used: ReadonlySet<string>
): Replayed | undefined {
  const projected = projectToolUpdates(
    request.messages,
    request.tools,
    'in-history',
    request.toolHistory
  );
  const turn = sessionTurnParts({ ...route, ...projected });
  const confirmed = new Set<Row>();
  const ids = new Set<string>();
  const parts: TurnPart[] = [];
  const own = rows.findIndex((row) => row.section.runId === runId);
  const confirm = (matches: (row: Row) => boolean, among = rows) => {
    const row = among.find((item) => item.whole && !confirmed.has(item) && matches(item));
    if (row) confirmed.add(row);
    return row;
  };
  // The input a turn answers is the closest one before its first record.
  const preceding = rows.slice(0, own < 0 ? rows.length : own).toReversed();
  for (let at = 0; at < turn.parts.length; at++) {
    const part = turn.parts[at]!;
    const { message, entries } = part;
    const kind = message.source?.kind;
    // The system prompt and the host's current text belong to each request itself.
    if (
      message.role === 'system' ||
      kind === 'runtime-context' ||
      (kind === 'runtime-notice' && !turn.interrupted.size)
    )
      continue;
    if (message.role === 'developer' || (message.role === 'user' && hostText.has(kind))) {
      parts.push(part);
      continue;
    }
    if (isInput(message)) {
      const row = confirm(
        ({ section }) =>
          section.role === 'input' &&
          !!section.sourceItemId &&
          section.text === entries[0]?.content,
        parts.some((item) => isInput(item.message)) ? rows : preceding
      );
      if (!row) break;
      parts.push({ ...part, entries: [...entries, ...materialsOf(row)] });
      continue;
    }
    if (message.role !== 'assistant' || turn.interrupted.has(message.id)) break;
    const [reply] = entries;
    const calls = reply?.toolCalls ?? [];
    const results = turn.parts.slice(at + 1, at + 1 + calls.length);
    const before = new Set(confirmed);
    const valid =
      !!reply &&
      !reply.contentParts &&
      (!reply.content ||
        confirm(
          ({ section }) =>
            section.role === 'agent' && section.runId === runId && section.text === reply.content
        )) &&
      calls.every((call) => {
        const result = results.find((item) => item.entries[0]?.toolCallId === call.id)?.entries[0];
        if (!result || result.contentParts || !lasting(call.id)) return false;
        if (ids.has(call.id) || used.has(call.id)) return false;
        return (
          ownRecords.has(call.name) ||
          !!confirm(
            ({ receipt }) =>
              receipt?.runId === runId &&
              receipt.id === call.id &&
              receipt.name === call.name &&
              shows(result.content, receipt)
          )
        );
      });
    if (!valid) {
      confirmed.clear();
      for (const row of before) confirmed.add(row);
      break;
    }
    for (const call of calls) ids.add(call.id);
    parts.push(part, ...results);
    at += calls.length;
  }
  const first = rows.find((row) => confirmed.has(row));
  if (!first) return;
  return {
    first,
    rows: confirmed,
    ids,
    size: size(parts.flatMap((part) => part.entries)),
    entries: (history) =>
      turnEntries({ parts, initial: turn.initial }, projected.tools, history).flat()
  };
}

export async function replaySession(input: {
  sections: RunSessionContext['sections'];
  given: readonly DriverTranscriptEntry[];
  route: Pick<GenerateOptions, 'provider' | 'model'>;
  /** Undefined when this Run may not repeat that one. */
  load(runId: string): Promise<RecordedRequest | undefined>;
}): Promise<SessionHistory> {
  const all = rowsOf(input.sections, input.given);
  if (!all) return { entries: [...input.given], materials: [], facts: [] };
  const inputs = new Set(
    all.flatMap(({ section }) =>
      section.role === 'input' && section.sourceItemId ? [section.inputId] : []
    )
  );
  const facts: DriverTranscriptEntry[] = [];
  const current: DriverTranscriptEntry[] = [];
  const earlier = new Map<string, DriverTranscriptEntry[]>();
  const rows: Row[] = [];
  for (const row of all) {
    const { section, given } = row;
    if (
      section.sourceItemId ||
      section.seq ||
      row.receipt ||
      (section.role !== 'input' && section.role !== 'notice')
    )
      rows.push(row);
    else if (section.inputId && inputs.has(section.inputId))
      earlier.set(section.inputId, [...(earlier.get(section.inputId) ?? []), ...given]);
    // Later turns see an attachment again, but no other text the host adds to an input.
    else if (section.contentParts || typeof parsed(section.text)?.attachmentId === 'string')
      current.push(...given);
    else facts.push({ role: 'user', content: `Current host notice.\n\n${section.text}` });
  }
  const materialsOf = ({ section }: Row) => earlier.get(section.inputId ?? '') ?? [];
  const used = new Set<string>();
  // Context pressure is measured on the sections, so repeated turns may outgrow theirs only a
  // little. A turn is judged by the turns before it: a later one must not change its text.
  let spare = 32 * 1024;
  const turns = new Map<Row, Replayed>();
  const repeated = new Set<Row>();
  for (const runId of new Set(rows.flatMap(({ section }) => section.runId ?? []))) {
    const request = await input.load(runId).catch(() => undefined);
    const free = rows.filter((row) => !repeated.has(row));
    const turn = request && replayTurn(runId, request, input.route, free, materialsOf, used);
    const growth = turn ? turn.size - size([...turn.rows].flatMap((row) => row.given)) : 0;
    if (!turn || growth > spare) continue;
    spare -= growth;
    for (const id of turn.ids) used.add(id);
    turns.set(turn.first, turn);
    for (const row of turn.rows) repeated.add(row);
  }
  const entries: DriverTranscriptEntry[] = [];
  for (const row of rows) {
    const turn = turns.get(row);
    if (turn) entries.push(...turn.entries(entries));
    if (repeated.has(row)) continue;
    entries.push(...compact(row, used));
    if (row.section.role === 'input') entries.push(...materialsOf(row));
  }
  return { entries, materials: current, facts };
}
