import { requireDefaultAgentRuntimeDeepEqual } from './platform-facilities.js';
import {
  projectReferenceAssembly,
  readReferenceProjection,
  type AgentReferenceAssembly
} from './context-references.js';

// Same comparator the domain's other revision checks use: the installed
// facility port (Node reference implementation on Node hosts, JSON-domain
// comparator in the mobile trusted bundle) — never a second policy.
const isDeepStrictEqual = (left: unknown, right: unknown): boolean =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);

type Message = {
  id?: unknown;
  role?: unknown;
  source?: { kind?: unknown; sections?: { name: string; text: string }[] };
  content?: unknown;
};

/** Native host-input revision policy. Reference content may change; execution
 * facts, tools, model configuration and other context contributions may not.
 * This structural check does not grant authority: the live Composer must first
 * report an authorized version change and validate the freshly assembled input. */
export function validNativeReferenceRevision(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
  sourceId: string
): boolean {
  try {
    const unpack = (request: Readonly<Record<string, unknown>>) => {
      const { messages, contextEvidence, ...metadata } = request;
      if (!Array.isArray(messages) || !Array.isArray(contextEvidence))
        throw new Error('缺少输入。');
      const receipts = contextEvidence.filter((entry) => entry.kind === 'keeco.references');
      if (receipts.length !== 1) throw new Error('引用不唯一。');
      const references = receipts[0].value as AgentReferenceAssembly;
      const text = projectReferenceAssembly(references.request, references)
        .transcript.map((entry) => entry.content)
        .join('\n\n');
      const dynamic = (message: Message) =>
        message.role === 'user' && message.source?.kind === 'runtime-context';
      const contexts = (messages as Message[]).filter(dynamic);
      const facts = (messages as Message[])
        .filter((message) => !dynamic(message))
        .map(({ id: _id, ...message }) => message);
      return {
        messages: (messages as Message[]).map(({ id: _id, ...message }) => message),
        metadata,
        contexts,
        facts,
        references,
        text,
        evidence: contextEvidence.filter((entry) => entry.kind !== 'keeco.references')
      };
    };
    const old = unpack(previous),
      fresh = unpack(next);
    const changed = old.references.references.find((entry) => entry.id === sourceId);
    // New durable inputs use the same latest-snapshot view as the adapter.
    // Older intents keep their append-only sequence. Both forms retain every
    // execution fact and validate the complete latest snapshot below.
    const projected =
      fresh.contexts.length === 1 &&
      old.contexts.length >= 1 &&
      fresh.messages.at(-1)?.role === 'user' &&
      fresh.messages.at(-1)?.source?.kind === 'runtime-context';
    const appended =
      fresh.contexts.length > old.contexts.length &&
      isDeepStrictEqual(old.contexts, fresh.contexts.slice(0, old.contexts.length)) &&
      isDeepStrictEqual(old.messages, fresh.messages.slice(0, old.messages.length)) &&
      fresh.messages
        .slice(old.messages.length)
        .every((message) => message.role === 'user' && message.source?.kind === 'runtime-context');
    if (
      !changed?.content ||
      isDeepStrictEqual(
        changed,
        fresh.references.references.find((entry) => entry.id === sourceId)
      ) ||
      !isDeepStrictEqual(old.metadata, fresh.metadata) ||
      !isDeepStrictEqual(old.facts, fresh.facts) ||
      !isDeepStrictEqual(old.evidence, fresh.evidence) ||
      !isDeepStrictEqual(old.references.request, fresh.references.request) ||
      (!projected && !appended)
    )
      return false;
    const sectionName = 'keeco-context:references';
    const checkSnapshot = (message: Message | undefined, referenceText: string) => {
      if (!message) throw new Error('缺少快照。');
      const sections = message.source?.sections ?? [];
      const referenceSections = sections.filter((section) => section.name === sectionName);
      if (
        referenceText
          ? referenceSections.length !== 1 || referenceSections[0]!.text !== referenceText
          : referenceSections.length !== 0
      )
        throw new Error('引用快照不匹配。');
      const body = sections.map((section) => section.text).join('\n\n');
      const text = body
        ? `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n${body}`
        : 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.';
      if (!isDeepStrictEqual(message.content, [{ type: 'text', text }]))
        throw new Error('快照内容不匹配。');
      return sections.filter((section) => section.name !== sectionName);
    };
    const unchanged = checkSnapshot(old.contexts.at(-1), old.text);
    // A failed preflight can leave additional, never-adopted snapshots in the
    // journal. Preserve and validate them, while only the latest reaches the model.
    for (const message of fresh.contexts.slice(old.contexts.length, -1)) {
      const referenceText =
        message.source?.sections?.find((section) => section.name === sectionName)?.text ?? '';
      readReferenceProjection(old.references.request, referenceText);
      if (!isDeepStrictEqual(unchanged, checkSnapshot(message, referenceText))) return false;
    }
    return isDeepStrictEqual(unchanged, checkSnapshot(fresh.contexts.at(-1), fresh.text));
  } catch {
    return false;
  }
}
