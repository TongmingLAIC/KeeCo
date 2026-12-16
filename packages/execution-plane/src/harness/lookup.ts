import type { CallCorrelationRecord, ToolDispatchIntent } from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { publicWebLookup } from '@keeco/plugins/sessions';
import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
import { hasToolResultFailure } from '../tool-result-preview.js';
import { nativeResultText } from './tool-content.js';

function latestInput(events: readonly SessionEvent[]) {
  return events.findLastIndex(
    (event) => event.type === 'user/message' && event.data.source.kind === 'user'
  );
}

function userText(events: readonly SessionEvent[], index: number): string {
  const input = events[index];
  if (input?.type !== 'user/message') return '';
  return input.data.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ');
}

const sources = [
  [/知识库|\bknowledge base\b/iu, ['knowledge.search', 'knowledge.sources.read']],
  [
    /会话|聊天记录|对话记录|\b(?:sessions?|chat history)\b/iu,
    ['session.search', 'session.messages.read']
  ],
  [
    /项目(?:资料|素材)|\bproject materials?\b/iu,
    ['project.materials.list', 'session.resource.read']
  ],
  [/待办|\b(?:my )?to-?dos?\b/iu, ['todos.read']],
  [
    /(?:我的|未读|最近|查看|看看|本机)通知|\b(?:my|unread|recent) notifications\b/iu,
    ['notifications.read']
  ]
] as const;

/** Candidates for normal discovery checks only. Never dispatch based on prompt text. */
export function suggestedReadTools(events: readonly SessionEvent[]): string[] {
  const text = userText(events, latestInput(events));
  const local = sources.flatMap(([pattern, tools]) => (pattern.test(text) ? [...tools] : []));
  if (local.length) {
    if (
      !/(?:查|搜|检索|读取|找|翻阅|看看|列出|有哪些|\b(?:search|find|read|list|show|look up)\b)/iu.test(
        text
      ) ||
      /(?:不要|不用|禁止|无需|别)(?:去|再)?(?:查|搜|检索|读取|访问|看)|\b(?:do not|don't) (?:search|find|read|access)\b/iu.test(
        text
      )
    )
      return [];
    return local;
  }
  const lookup = publicWebLookup(text);
  if (lookup === 'search') return ['web.search', 'web.fetch'];
  return lookup === 'fetch' ? ['web.fetch'] : [];
}

type Result = SessionEvent<'tool/result'>['data'];
const readActivities = new Set([
  'search',
  'fileRead',
  'fileFind',
  'resourceRead',
  'webRead',
  'knowledge'
]);
const sameRequest = (a: ToolDispatchIntent, b: ToolDispatchIntent) =>
  a.executionPin?.capability === b.executionPin?.capability &&
  a.executionPin?.operation === b.executionPin?.operation &&
  a.schemaDigest === b.schemaDigest &&
  a.activity === b.activity &&
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(a.arguments, b.arguments);

function failedRead(call: CallCorrelationRecord) {
  const value = (call.receipt?.result as { value?: unknown } | undefined)?.value;
  if (hasToolResultFailure(value)) return true;
  if (call.intent?.executionPin?.capability === 'web.fetch') {
    const status = (value as { result?: { statusCode?: number } } | undefined)?.result?.statusCode;
    return typeof status === 'number' && (status < 200 || status >= 300);
  }
  return false;
}

/** Compare only current, committed reads. Never put arguments or tool output in instructions. */
export function lookupReminder(
  runId: string,
  events: readonly SessionEvent[],
  calls: readonly CallCorrelationRecord[]
): string | null {
  const input = latestInput(events);
  if (input < 0) return null;
  const recent: Result[] = [];
  for (let i = events.length - 1; i > input && recent.length < 32; i--) {
    const event = events[i]!;
    if (event.type === 'turn/end' || event.type === 'compaction/result') break;
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append') continue;
    if (recent.length && event.data.turn !== recent[0]!.turn) break;
    recent.push(event.data);
  }
  if (
    !recent.length ||
    /轮询|监控|持续(?:跟踪|关注|检查)|定时检查|\b(?:poll|monitor|keep checking)\b/iu.test(
      userText(events, input)
    )
  )
    return null;
  const records = new Map(
    calls
      .filter(
        (call) =>
          call.kind === 'tool' &&
          call.runId === runId &&
          call.dispatchState === 'completed' &&
          call.receipt?.outcome === 'succeeded' &&
          !call.intent?.notDispatched
      )
      .map((call) => [call.callId, call])
  );
  const current: { intent: ToolDispatchIntent; text: string }[] = [];
  let webPages = true;
  for (const row of recent) {
    const latest = row.step === recent[0]!.step;
    const call = records.get(`tool:${row.message.toolCallId}`);
    const intent = call?.intent;
    if (!call || !intent?.executionPin || row.message.isError) {
      if (latest) return null;
      break;
    }
    const capability = intent.executionPin.capability;
    const page =
      capability === 'web.fetch' ||
      capability === 'browser.read' ||
      (capability === 'browser.open' && intent.arguments['temporary'] === true);
    if (latest && !page) webPages = false;
    if (failedRead(call)) {
      if (!latest) break;
      return page
        ? 'The page did not load successfully. Check the failure and available evidence. Respect access restrictions. Do not repeat an unchanged failed request.'
        : null;
    }
    if (intent.sideEffect !== 'none' || !readActivities.has(intent.activity ?? '')) {
      if (latest) {
        if (!page) return null;
        continue;
      }
      break;
    }
    const body = nativeResultText(row.message);
    if (body === undefined) return null;
    // Budgeted previews have a different locator for each call, even for identical reads.
    const text = body.startsWith('{"historicalEvidence":{"version":"tool-result-preview-v1"')
      ? (JSON.stringify((call.receipt?.result as { value?: unknown })?.value) ?? body)
      : body;
    if (latest) {
      current.push({ intent, text });
      continue;
    }
    // Compare only the nearest matching observation. A changed result invalidates older matches.
    const index = current.findIndex((read) => sameRequest(read.intent, intent));
    if (index < 0) continue;
    const [match] = current.splice(index, 1);
    if (match!.text === text)
      return 'A read returned the same content as an earlier step. Reuse the matching result if still applicable. Change source or scope for missing information. Continue required monitoring, verification and unfinished work.';
    if (!current.length) break;
  }
  return webPages
    ? 'Check source, date and relevance now. If the verified facts answer the request, respond with sources this turn. For incomplete pages, conflicts or requested research, continue with the specific missing evidence.'
    : null;
}
