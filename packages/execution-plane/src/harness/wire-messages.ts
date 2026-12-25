/**
 * Where each part of a request goes when the session keeps one tool list.
 *
 * Everything the next request repeats comes first and only grows: standing facts,
 * earlier turns, this turn. What changes between requests comes after it.
 */
import { joinContextSections } from '@keeco/harness/runtime/context';
import type {
  ContextSnapshotSection,
  GenerateOptions,
  UserMessage
} from '@keeco/harness/runtime/types';
import type { DriverTranscriptEntry } from '@keeco/agent-runtime';
import { SESSION_TRANSCRIPT_SECTION_PREFIX } from './context.js';
import { toolDefinitionsText, toolDefinitionText } from './wire.js';

type Message = GenerateOptions['messages'][number];

/** Facts about the session that rarely change. */
export const standingSections: ReadonlySet<string> = new Set([
  'session_capabilities',
  'available_skills',
  'available_mcp_servers',
  'available_plugins',
  'available_agents'
]);

export interface ArrangedMessages {
  standing?: string;
  /** The sealed history section of this Run. */
  history?: string;
  messages: Message[];
  /** Position of the first message that the next request does not repeat. */
  changing: number;
  /** Position after the host's own text. */
  resumes: number;
}

const isContext = (message: Message): message is UserMessage =>
  message.role === 'user' && message.source?.kind === 'runtime-context';
const noticeName = ({ role, source }: Message) =>
  role === 'user' && source?.kind === 'runtime-notice' && !source.outputRecovery
    ? source.name
    : undefined;

function sectionsOf({ source, content }: Message): readonly ContextSnapshotSection[] | undefined {
  if (source?.kind !== 'runtime-context' || source.form !== 'snapshot') return;
  return content.length === 1 &&
    content[0]?.type === 'text' &&
    content[0].text === joinContextSections(source.sections)
    ? source.sections
    : undefined;
}

function split(snapshot: Message | undefined) {
  const sections = snapshot && sectionsOf(snapshot);
  const history = sections?.filter(({ name }) =>
    name.startsWith(SESSION_TRANSCRIPT_SECTION_PREFIX)
  );
  if (history && history.length > 1) throw new Error('context_history_container_mismatch');
  return {
    history: history?.[0]?.text,
    standing: new Map(
      sections?.flatMap(({ name, text }) =>
        standingSections.has(name) ? [[name, text] as const] : []
      )
    ),
    rest: sections?.filter(
      (section) => section !== history?.[0] && !standingSections.has(section.name)
    )
  };
}

/** After the last completed exchange. A host snapshot never crosses an input that has no
 * reply yet, an unfinished tool batch or an output continuation. */
function endOfExchanges(
  messages: readonly Message[],
  from: number,
  interrupted: ReadonlySet<string>
) {
  let end = from;
  for (let at = from; at < messages.length;) {
    const reply = messages[at]!;
    if (reply.role === 'user' || reply.role === 'developer') {
      at++;
      continue;
    }
    if (reply.role !== 'assistant' || interrupted.has(reply.id)) break;
    const pending = new Set(
      reply.content.flatMap((block) => (block.type === 'tool-call' ? [block.id] : []))
    );
    at++;
    if (!pending.size && messages[at]?.role !== 'user') break;
    while (pending.size) {
      const result = messages[at];
      if (result?.role !== 'tool' || !pending.delete(result.toolCallId)) return end;
      at++;
    }
    if (messages[at]?.role === 'tool') break;
    while (messages[at]?.role === 'developer') at++;
    end = at;
  }
  return end;
}

export function arrangeMessages(
  all: readonly Message[],
  interrupted: ReadonlySet<string>
): ArrangedMessages {
  const contexts = all.filter(isContext);
  const latest = contexts.at(-1);
  const first = split(contexts[0]);
  const current = split(latest);
  const answered = all.findLastIndex((message) => message.role === 'assistant');
  // A reminder is for the next reply. Only the state of the plan outlives it.
  const plan = all.findLast((message) => {
    const name = noticeName(message);
    return name?.startsWith('keeco-plan-progress:') && !name.endsWith(':review');
  });
  const body: Message[] = [];
  let from = 0;
  for (const [index, message] of all.entries()) {
    if (message === latest) from = body.length;
    if (isContext(message) || message === plan) continue;
    if (noticeName(message) !== undefined && index < answered) continue;
    body.push(message);
  }
  const text = (snapshot: UserMessage, content: string): UserMessage => ({
    ...snapshot,
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: content }]
  });
  const updates = [...current.standing].filter(
    ([name, value]) => first.standing.get(name) !== value
  );
  const ended = [...first.standing.keys()].filter((name) => !current.standing.has(name));
  const host: Message[] = [];
  if (latest) {
    const sections = [
      ...(ended.length ? [`These standing sections no longer apply: ${ended.join(', ')}.`] : []),
      ...updates.map(([, value]) => value),
      ...(current.rest ?? []).map((section) => section.text)
    ].filter(Boolean);
    if (!current.rest) host.push(latest);
    else if (sections.length)
      host.push(
        text(
          latest,
          `Current runtime context. It replaces earlier runtime context on the same subject.\n\n${sections.join('\n\n')}`
        )
      );
  }
  if (plan) host.push(plan);
  const at = latest
    ? body.slice(0, from).some((message) => message.role === 'user')
      ? endOfExchanges(body, from, interrupted)
      : from
    : body.length;
  const messages = [...body.slice(0, at), ...host, ...body.slice(at)];
  const notice = messages.findIndex((message) => noticeName(message) !== undefined);
  return {
    ...(first.standing.size
      ? {
          standing: `Standing runtime context. It applies until a later one replaces it.\n\n${[
            ...first.standing.values()
          ].join('\n\n')}`
        }
      : {}),
    ...(current.history === undefined ? {} : { history: current.history }),
    messages,
    changing: Math.min(host.length ? at : messages.length, notice < 0 ? messages.length : notice),
    resumes: at + host.length
  };
}

/** Definitions the conversation does not hold yet. */
export function missingDefinitions(
  names: readonly string[],
  tools: GenerateOptions['tools'],
  held: readonly (readonly DriverTranscriptEntry[])[]
): DriverTranscriptEntry[] {
  const definitions = names.flatMap((name) => {
    const tool = tools?.find((item) => item.name === name && item.deferLoading === true);
    const text = tool && toolDefinitionText(tool);
    return text && !held.some((entries) => entries.some((entry) => entry.content.includes(text)))
      ? [text]
      : [];
  });
  return definitions.length ? [{ role: 'user', content: toolDefinitionsText(definitions) }] : [];
}
