const routineLookups = new Set([
  'tools.load',
  'catalog.search',
  'agent.result',
  'office.listthemes',
  'office.listtemplates'
]);

export function canIssueRoutineLookup(name: string): boolean {
  return routineLookups.has(name) || name === 'office.use';
}

export function isOfficeCatalog(name: string, args?: string): boolean {
  if (name !== 'office.use') return name === 'office.listthemes' || name === 'office.listtemplates';
  try {
    const operation = JSON.parse(args ?? '{}')?.operation;
    return operation === 'listthemes' || operation === 'listtemplates';
  } catch {
    return false;
  }
}

export function isRoutineLookup(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string')
    return false;
  return (
    routineLookups.has(value.name) ||
    isOfficeCatalog(
      value.name,
      'arguments' in value && typeof value.arguments === 'string' ? value.arguments : undefined
    )
  );
}

// Provider text often precedes the tool-call delta. Keep a short introduction
// provisional; release ordinary answer paragraphs together, in their original order.
export class SessionLookupPreview {
  private pending = '';
  private streaming = false;

  constructor(private readonly lookupTurn: boolean) {}

  text(delta: string): string {
    if (this.lookupTurn) return '';
    if (this.streaming) return delta;
    this.pending += delta;
    if (this.pending.length < 64) return '';
    this.streaming = true;
    const paragraph = this.pending;
    this.pending = '';
    return paragraph;
  }
}

interface PreviewMessage {
  role: string;
  content?: unknown;
  toolCalls?: readonly { id: string; name: string; arguments: string }[];
  toolCallId?: string;
  source?: { kind?: unknown };
}

/** Explicit lookup requests and their immediate follow-up use receipt publication.
 * Runtime-context snapshots also have the user role and may describe search tools. */
export function lookupPreviewTurn(messages: readonly PreviewMessage[]) {
  const index = messages.findLastIndex(
    (m) =>
      m.role === 'user' &&
      m.source?.kind !== 'runtime-context' &&
      m.source?.kind !== 'runtime-notice'
  );
  if (index < 0) return false;
  const turn = messages.slice(index + 1);
  const assistantIndex = turn.findLastIndex((message) => message.role === 'assistant');
  const assistant = turn[assistantIndex];
  const results = turn.slice(assistantIndex + 1).filter((message) => message.role === 'tool');
  if (assistant || results.length) {
    // The driver stores calls separately. The native harness keeps them in content blocks.
    const calls =
      assistant?.toolCalls ??
      (Array.isArray(assistant?.content)
        ? assistant.content.filter((block) => block?.type === 'tool-call')
        : []);
    const lookupIds = new Set(calls.filter(isRoutineLookup).map((call) => call.id));
    return (
      results.length > 0 &&
      calls.every(isRoutineLookup) &&
      results.every((result) => !!result.toolCallId && lookupIds.has(result.toolCallId))
    );
  }
  const content = messages[index]?.content;
  const text = Array.isArray(content)
    ? content
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('')
    : content;
  return (
    typeof text === 'string' &&
    /搜索|检索|查询|回读|查找|\b(?:search|lookup|look up|tools\.load|agent\.result)\b/i.test(text)
  );
}
