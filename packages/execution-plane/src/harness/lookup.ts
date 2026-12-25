import { readSources } from '@keeco/plugins/composition/session-policy';
import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
import type { CallCorrelationRecord, ToolDispatchIntent } from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { publicWebLookup } from '@keeco/plugin-platform/composition/portable';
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

/** What the user asked last, including input that arrived while the Run was working. */
export function latestUserText(events: readonly SessionEvent[]) {
  return userText(events, latestInput(events));
}

const reportTask =
  /(?:日报|周报|月报|季报|年报|例会汇报|工作汇报|工作总结|[本上这下](?:周|月|季度|年度)(?:的)?(?:汇报|工作进展|工作要点))|\b(?:daily|weekly|monthly|quarterly|annual|status)\s+(?:progress\s+|work\s+|meeting\s+)?(?:reports?|updates?|summar(?:y|ies))\b/iu;
const noLookup =
  /(?:不要|不用|禁止|无需|别)(?:去|再)?(?:查|搜|检索|读取|访问|看)|[只仅](?:用|根据|依据|参考|基于)(?:下[面列]|以[下上]|所给|提供|附件|这)|\b(?:do not|don't) (?:search|find|read|access)\b/iu;

function draftingReport(text: string) {
  return (
    reportTask.test(text) &&
    /写|起草|整理|汇总|生成|做|编制|延续|沿用|\b(?:write|draft|prepare|continue|update|compile)\b/iu.test(
      text
    ) &&
    !/示例|范文|怎么写|如何写|翻译|润色|how to write/iu.test(text)
  );
}

const extendedWork =
  /深入|详细|全面|分析|研究|调查|比较|对比|评估|推理|原因|为什么|方案|建议|预测|报告|整理|撰写|制作|监控|跟踪|持续|定时|轮询|多[个家源]|交叉|分别|逐[个一项]|至少|\b(?:deep|detailed|comprehensive|analy\w*|research|compare|evaluate|why|recommend\w*|report|write|create|monitor|track|poll|multiple|each|at least|sources)\b/iu;
const localOrRestricted =
  /我的|本地|项目|文件|工作区|文档|会话|聊天|通知|邮件|收件箱|日程|日历|会议|提醒|待办|任务|日志|订单|附件|知识库|代码|离线|不要|不用|禁止|无需|别(?:查|联网|上网)|\b(?:my|local|project|workspace|files?|documents?|sessions?|chats?|messages?|inbox|emails?|calendar|meetings?|remind|tasks?|logs?|attachments?|offline|do not|don't|no web)\b/iu;

function briefQuestion(text: string) {
  return (
    !!text.trim() &&
    text.length <= 160 &&
    !/[\n;；]/u.test(text) &&
    !localOrRestricted.test(text) &&
    !extendedWork.test(text)
  );
}

export function isBriefWebLookup(text: string) {
  if (!briefQuestion(text)) return false;
  const lookup = publicWebLookup(text);
  if (lookup) return lookup === 'search';
  const dated = /今天|今日|目前|现在|最新|近期|实时|\b(?:today|latest|current|right now)\b/iu;
  const ask =
    /看看|看下|看一下|查|搜一下|找一下|怎么样|多少|如何|是什么|\b(?:check|look up|find|what(?:'s| is))\b/iu;
  return dated.test(text) && ask.test(text);
}

/** Candidates for normal discovery checks only. Never dispatch based on prompt text. */
export function suggestedReadTools(
  events: readonly SessionEvent[],
  briefLookups = false
): string[] {
  const text = latestUserText(events);
  if (noLookup.test(text)) return [];
  if (draftingReport(text)) return readSources.flatMap((source) => source.report ?? []);
  const local = readSources.flatMap(({ local }) => (local?.match.test(text) ? [local] : []));
  if (local.length) {
    if (
      !/(?:查|搜|核实|核对|检索|读取|找|翻阅|看看|列出|有哪些|\b(?:search|find|read|list|show|look up)\b)/iu.test(
        text
      )
    )
      return local.flatMap((source) => (source.prepare ? source.tools : []));
    return local.flatMap((source) => source.tools);
  }
  const lookup = publicWebLookup(text);
  if (lookup === 'search' || (!lookup && briefLookups && isBriefWebLookup(text)))
    return readSources.flatMap((source) => source.search ?? []);
  return lookup === 'fetch' ? readSources.flatMap((source) => source.fetch ?? []) : [];
}

type Result = SessionEvent<'tool/result'>['data'];
function stalledDiscovery(recent: Result[], records: Map<string, CallCorrelationRecord>) {
  const steps = new Set<number>();
  for (const row of recent) {
    const call = records.get(`tool:${row.message.toolCallId}`);
    if (call?.intent?.executionPin?.capability !== 'tools.load' || call.intent.notDispatched) break;
    const value = (
      call.receipt?.result as
        { value?: { loadedTools?: string[]; alreadyLoaded?: string[] } } | undefined
    )?.value;
    if (
      call.receipt?.outcome === 'succeeded' &&
      (!Array.isArray(value?.loadedTools) ||
        value.loadedTools.some(
          (name) => !Array.isArray(value.alreadyLoaded) || !value.alreadyLoaded.includes(name)
        ))
    )
      break;
    steps.add(row.step);
  }
  return steps.size >= 2;
}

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
  const capability = call.intent?.executionPin?.capability;
  return (
    hasToolResultFailure(value) || !!(capability && toolResultPolicy(capability)?.failed?.(value))
  );
}

/** A batch is one round. Discovery and paging a receipt do not reset the lookup budget. */
function briefLookupReminder(recent: Result[], records: Map<string, CallCorrelationRecord>) {
  const rounds = new Set<number>();
  let hasContent = false;
  for (const row of recent) {
    const call = records.get(`tool:${row.message.toolCallId}`);
    const intent = call?.intent;
    const capability = intent?.executionPin?.capability;
    if (!call || !intent || !capability || intent.notDispatched || !call.receipt) return null;
    if (capability === 'agent.result' || capability === 'tools.load') continue;
    const policy = toolResultPolicy(capability);
    if (!policy?.guided?.(intent.arguments) || !policy.empty) return null;
    if (call.receipt.outcome === 'cancelled') return null;
    rounds.add(row.step);
    if (
      !row.message.isError &&
      call.receipt.outcome === 'succeeded' &&
      !failedRead(call) &&
      !policy.empty((call.receipt.result as { value?: unknown } | undefined)?.value)
    )
      hasContent = true;
  }
  if (!rounds.size) return null;
  if (!hasContent) {
    return rounds.size === 1
      ? '本轮未取得可核实内容。不要反复改写同一检索或排查搜索服务。遵守权限和网络策略，若有可用的独立来源，直接读取。'
      : '连续查询未获得可核实内容。停止重复试探。仅在有明确可用的新来源时补查核心事实，否则说明无法核实的部分，不猜测。';
  }
  if (rounds.size === 1)
    return '先核对已有结果的对象、日期和出处。足以回答就立即给出简短结论和来源；否则只补查影响结论的必要事实，独立读取合并到一轮。';
  return rounds.size === 2
    ? '已完成两轮查询。直接用核实过的内容回答，省略附带背景。仅为解决关键缺口、冲突或用户要求的核验继续。'
    : '优先在本轮给出已核实的结论、时间与来源，说明仍不确定的部分。停止扩展范围、逐页换源和重复回读。必要的核验和明确要求的任务仍须完成。';
}

/** Compare only current, committed reads. Never put arguments or tool output in instructions. */
export function lookupReminder(
  runId: string,
  events: readonly SessionEvent[],
  calls: readonly CallCorrelationRecord[],
  briefLookups = false
): string | null {
  const input = latestInput(events);
  if (input < 0) return null;
  const text = userText(events, input);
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
    /轮询|监控|持续(?:跟踪|关注|检查)|定时检查|\b(?:poll|monitor|keep checking)\b/iu.test(text)
  )
    return null;
  const records = new Map(
    calls
      .filter(
        (call) => call.kind === 'tool' && call.runId === runId && call.dispatchState === 'completed'
      )
      .map((call) => [call.callId, call])
  );
  if (stalledDiscovery(recent, records))
    return '连续检索没有加载新操作。停止改写相同的查询，直接使用可用操作和已有结果。缺少必要资料时说明具体缺口。';
  const budget = briefLookups && briefQuestion(text) ? briefLookupReminder(recent, records) : null;
  const current: { intent: ToolDispatchIntent; text: string }[] = [];
  let webPages = true;
  for (const row of recent) {
    const latest = row.step === recent[0]!.step;
    const call = records.get(`tool:${row.message.toolCallId}`);
    const intent = call?.intent;
    if (
      !intent?.executionPin ||
      intent.notDispatched ||
      call?.receipt?.outcome !== 'succeeded' ||
      row.message.isError
    ) {
      if (latest) return budget;
      break;
    }
    const capability = intent.executionPin.capability;
    const page = toolResultPolicy(capability)?.isPage?.(intent.arguments);
    if (latest && !page) webPages = false;
    if (failedRead(call)) {
      if (!latest) break;
      return (
        budget ??
        (page
          ? 'The page did not load successfully. Check the failure and available evidence. Respect access restrictions. Do not repeat an unchanged failed request.'
          : null)
      );
    }
    if (intent.sideEffect !== 'none' || !readActivities.has(intent.activity ?? '')) {
      if (latest) {
        if (!page) return budget;
        continue;
      }
      break;
    }
    const body = nativeResultText(row.message);
    if (body === undefined) return budget;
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
  if (budget) return budget;
  return webPages
    ? 'Check source, date and relevance now. If the verified facts answer the request, respond with sources this turn. For incomplete pages, conflicts or requested research, continue with the specific missing evidence.'
    : null;
}
