import { callPresenters, toolMetadata } from '../plugins/sessionCalls';
import { capabilityNames as names } from '@keeco/shared/pluginUI/capabilityNames';
export { capabilityName } from '@keeco/shared/pluginUI/capabilityNames';
import { clip, record, decodeCallValue } from '@keeco/shared/pluginUI/callValues';
export { record, decodeCallValue } from '@keeco/shared/pluginUI/callValues';
import { z } from 'zod';
import { recordedTools } from '../plugins/recordedTools';
import { catalogDiscoveryTools, catalogDetailTools, localizedAssetField } from '@keeco/contracts';
import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { currentCapabilityId, migrateToolDisplay, readSessionActivityText } from '@keeco/contracts';

import { localizedAsset, type AssetLocalization } from '@keeco/contracts';
import { projectFileActivity, sessionActivitySchema, type SessionActivity } from '@keeco/contracts';
import { isOpaqueToolName, mcpCallLabel, mcpOutcome, mcpOutput } from './mcpCallPresentation';
import { isApplicationAuthorizationFailure } from './executionFailure';
/** Derive a user-facing call view from durable facts without changing their identities. */
export type CallStatus =
  | 'running'
  | 'succeeded'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown'
  | 'waiting'
  | 'superseded';

const lineChangesSchema = z.object({
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative()
});

export function fileOperation(identity: string) {
  if (identity === 'write_file') return 'write';
  if (identity === 'apply_patch') return 'edit';
  return toolMetadata(identity)?.file;
}

export interface CallClause {
  clause: 'explore' | 'run' | 'change';
  /** DSH counts this call as generic tool use until its session activity arrives. */
  generic: boolean;
}

/** Which counted clause a call reads under: reads, runs and changes, by category or by tool. */
export function callClause(view: ReturnType<typeof presentCall>): CallClause | undefined {
  if (view.category === 'edit') return { clause: 'change', generic: false };
  if (view.category === 'command') return { clause: 'run', generic: false };
  if (['read', 'search', 'web'].includes(view.category))
    return { clause: 'explore', generic: false };
  if (view.activityAction === 'memoryRead') return { clause: 'explore', generic: true };
  if (['read_image', 'view_image'].includes(view.identity))
    return { clause: 'explore', generic: false };
  if (['bash', 'pwsh', 'write_stdin', 'run_code', 'cua_run_code'].includes(view.identity))
    return { clause: 'run', generic: false };
  const clause = toolMetadata(view.identity)?.clause;
  if (clause) return { clause, generic: true };
  if (['write_file', 'apply_patch'].includes(view.identity))
    return { clause: 'change', generic: true };
  return undefined;
}

/** A call whose subject is one file: a read or a change, before or after its activity arrives. */
export function callFileCategory(
  view: ReturnType<typeof presentCall>
): 'read' | 'edit' | undefined {
  if (callClause(view)?.clause === 'change') return 'edit';
  return view.category === 'read' || fileOperation(view.identity) === 'read' ? 'read' : undefined;
}

/**
 * The row verb of a read, change, command or search: in progress while running, in the past
 * once done. Other tools keep their conversation label, as does any call that did not finish.
 */
export function callVerb(view: ReturnType<typeof presentCall>, language = i18n.language): string {
  if (view.rowDisplay?.category || view.activityAction === 'webOpen' || view.category === 'memory')
    return view.label;
  const phrase = (progress: string, past: string) =>
    view.status === 'running'
      ? interfaceCopy(progress, {}, language)
      : view.status === 'succeeded' || view.status === 'completed'
        ? interfaceCopy(past, {}, language)
        : view.label;
  const picture = view.identity === 'read_image' || view.identity === 'view_image';
  if (picture) return phrase('正在查看', '已查看');
  const clause = callClause(view);
  if (!clause) return view.label;
  if (clause.clause === 'change')
    return fileOperation(view.identity) === 'remove'
      ? phrase('正在删除', '已删除')
      : fileOperation(view.identity) === 'write'
        ? phrase('正在写入', '已写入')
        : phrase('正在编辑', '已编辑');
  if (clause.clause === 'run') return phrase('正在执行', '已执行');
  // Browsing a folder keeps its own name: it lists a place rather than looks something up.
  if (fileOperation(view.identity) === 'list') return view.label;
  if (view.category === 'web') return phrase('正在抓取', '网页抓取');
  if (view.category === 'search') return phrase('正在搜索', '已搜索');
  return phrase('正在读取', '已读取');
}

export function hasPendingApproval(payload: unknown): boolean {
  const value = record(payload);
  return (
    record(value?.approval)?.status === 'pending' &&
    ![
      'succeeded',
      'completed',
      'ok',
      'failed',
      'error',
      'rejected',
      'refused',
      'superseded',
      'canceled',
      'cancelled'
    ].includes(String(value?.status).toLowerCase())
  );
}
const decode = decodeCallValue;

/** Context preparation has no tool dispatch. Keep its durable receipt while
 * excluding it from the user-facing tool execution history. */
export function callPresentationRole(value: unknown): 'call' | 'skill-context' | 'internal' {
  const payload = record(value);
  const receipt = record(decode(payload?.receipt ?? payload?.detail));
  if (
    ['graph.sealed', 'plugin.applied', 'plugin.lifecycle'].includes(
      String(payload?.lastEventType)
    ) ||
    receipt?.adoption === 'execution_binding' ||
    // The plan card itself shows every plan update; the header shows the title.
    payload?.tool === 'agent.plan' ||
    // The final reply and task outcome represent this internal acknowledgement.
    // A failed finalization remains visible for diagnosis and recovery, a voided one is replaced.
    (payload?.tool === 'agent.finish' &&
      ['succeeded', 'cancelled'].includes(String(payload.status))) ||
    payload?.tool === 'session.title'
  )
    return 'internal';
  if (payload?.lastEventType === 'skill.applied' || receipt?.adoption === 'prompt_context')
    return 'skill-context';
  return 'call';
}
function readableToolName(name: string | undefined, language: string): string | undefined {
  const known = name && names[currentCapabilityId(name)];
  if (known) return interfaceCopy(known, {}, language);
  const alias = recordedTools.providerName(name);
  if (alias) return alias;
  if (!name || /^(?:plugin\.|[\w-]+:)|^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(name)) return undefined;
  return name;
}
function fallbackToolLabel(tool: string | undefined, language: string): string {
  const specific = callPresenters.fallback(tool, language);
  if (specific) return specific;
  const name = tool?.trim();
  if (name && isOpaqueToolName(name)) return interfaceCopy('调用工具', {}, language);
  return name
    ? interfaceCopy('使用工具 {{v0}}', { v0: name }, language)
    : interfaceCopy('未识别的工具调用', {}, language);
}
// Localization follows semantic actions from the server, not provider function names.
const activityLabels: Record<SessionActivity['action'], [string, string]> = {
  generate: ['生成回复', 'model'],
  memoryRead: ['读取记忆', 'memory'],
  memoryWrite: ['保存记忆', 'memory'],
  normalize: ['规范化文本', 'tool'],
  ask: ['询问用户', 'question'],
  delegate: ['分派子任务', 'team'],
  delegations: ['查看子任务进度', 'team'],
  resourceRead: ['读取资料', 'read'],
  resourceLink: ['添加参考资料', 'tool'],
  surface: ['展示交互内容', 'tool'],
  knowledge: ['检索知识库', 'search'],
  skillRead: ['阅读技能', 'read'],
  skillLoad: ['加载技能', 'read'],
  pluginLoad: ['加载工具', 'plugin'],
  search: ['搜索网页', 'search'],
  webOpen: ['打开网页', 'web'],
  webRead: ['阅读网页', 'web'],
  fileFind: ['查找文件', 'search'],
  fileRead: ['读取文件', 'read'],
  fileWrite: ['修改文件', 'edit'],
  command: ['运行命令', 'command'],
  tool: ['使用工具', 'tool']
};
function toolProviderName(source: unknown, language: string, application = false): string {
  const provider = localizedAssetField(source, 'provider', language).trim();
  return application ? provider : (callPresenters.provider(provider, language) ?? provider);
}
function toolDisplayLabel(
  source: AssetLocalization & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
  },
  language: string,
  application = false
): string {
  const display = {
    ...source,
    provider: localizedAssetField(source, 'provider', language),
    operation: localizedAssetField(source, 'operation', language)
  };
  const localized = readableToolName(localizedAsset(source, language).name, language);
  if (application) return `${display.provider} · ${display.operation}`;
  if (localized) {
    const provider = toolProviderName(source, language);
    if (!provider || localized === provider || localized.startsWith(`${provider} · `))
      return localized;
    return `${provider} · ${localized}`;
  }
  if (language.startsWith('en')) return `${display.provider} · ${display.operation}`;
  const provider = toolProviderName(source, language);
  const operation =
    callPresenters.operation(display.provider, display.operation, language) ?? display.operation;
  return provider ? `${provider} · ${operation}` : operation;
}

function callPermissionNotice(
  payload: Record<string, unknown>,
  receipt: Record<string, unknown> | undefined,
  language: string
): string | undefined {
  if (payload.externalActivity) return undefined;
  const destination = record(receipt?.applicationDeclaration)?.destination;
  if (receipt?.permissionReview === 'passed' && typeof destination === 'string' && destination) {
    return interfaceCopy(
      '本次调用已通过会话权限审查，申报范围为「{{destination}}」。',
      { destination },
      language
    );
  }
  if (record(payload.approval)?.status === 'approved')
    return interfaceCopy('本次调用的审批已通过。', {}, language);
  return undefined;
}

export function isDiscoveryTool(tool: string | undefined): boolean {
  return (
    tool === 'tools.load' ||
    tool === 'capabilities.search' ||
    tool === 'catalog.search' ||
    (tool !== undefined && catalogDiscoveryTools.includes(tool))
  );
}

function discoveryResult(output: unknown, language: string): string | undefined {
  const result = record(output);
  if (!result) return undefined;
  if (typeof result.reviewUrl === 'string') return interfaceCopy('可查看授权申请', {}, language);
  if (Array.isArray(result.modules)) {
    let count = 0;
    for (const module of result.modules) {
      const operations = record(module)?.operations;
      if (typeof operations !== 'number' || !Number.isSafeInteger(operations) || operations < 0)
        return undefined;
      count += operations;
    }
    return interfaceCopy('{{v0}} 个工具', { v0: count }, language);
  }
  if (Array.isArray(result.unavailableSources) && result.unavailableSources.includes('catalog'))
    return interfaceCopy('能力目录暂不可用', {}, language);
  const matches = result.items ?? result.loadedTools ?? result.operations ?? result.tools;
  if (!Array.isArray(matches)) return undefined;
  const operations = record(result.operations)?.names;
  if (
    matches.length > 0 &&
    matches === result.items &&
    !result.hasMore &&
    !(Array.isArray(operations) && operations.length) &&
    matches.every((item) => record(item)?.admissionReason === 'enterprise_grant_required')
  )
    return interfaceCopy('企业未授权', {}, language);
  const count = matches.length || (Array.isArray(operations) ? operations.length : 0);
  return interfaceCopy(
    '{{v0}} 个匹配{{v1}}',
    {
      v0: result.hasMore === true && count > 0 ? `${count}+` : count,
      v1: ''
    },
    language
  );
}

export function presentCall(value: unknown, language = i18n.language) {
  const payload = record(value) ?? {};
  const receiptValue = decode(payload.receipt ?? payload.detail);
  const receipt = record(receiptValue);
  const decodedOutput = decode(receipt?.output);
  const nativeOutput = record(decodedOutput);
  const producerValue = nativeOutput?.isError === false ? record(nativeOutput.value) : nativeOutput;
  const plugin = recordedTools.owner(payload.tool);
  const pluginReceipt = plugin?.decode(payload);
  const parameters = pluginReceipt?.parameters ?? decode(receipt?.parameters);
  const envelope = record(parameters);
  const tool = typeof payload.tool === 'string' ? payload.tool : undefined;
  const operation =
    typeof envelope?.operation === 'string' &&
    (plugin || Object.hasOwn(envelope, 'arguments') || tool?.startsWith('plugin.native-'))
      ? envelope.operation
      : undefined;
  const mcpLabel = mcpCallLabel(tool, receipt, operation, language);
  const mcp = mcpLabel ? mcpOutcome(producerValue) : undefined;
  const opaqueTool = tool && (mcpLabel || isOpaqueToolName(tool)) ? tool : undefined;
  const title = typeof payload.title === 'string' ? payload.title : undefined;
  const identity =
    payload.kind === 'model' || receipt?.kind === 'model'
      ? 'model.generate'
      : currentCapabilityId(operation ?? tool ?? title ?? interfaceCopy('调用', {}, language));
  const humanTitle =
    title && (!opaqueTool || !title.includes(opaqueTool)) && /[\u3400-\u9fff]/u.test(title)
      ? (names[title] ?? title.trim().slice(0, 80))
      : undefined;
  const preparingPlugin = title?.startsWith('载入插件 ');
  const preparingSkill = title?.startsWith('载入技能 ');
  const parsedActivity = sessionActivitySchema.safeParse(readSessionActivityText(payload.activity));
  const parsedDisplay = sessionActivitySchema.shape.toolDisplay.safeParse(
    record(payload.toolDisplay)
      ? migrateToolDisplay(record(payload.toolDisplay)!)
      : payload.toolDisplay
  );
  const discovery = isDiscoveryTool(identity);
  const recordedActivity = parsedActivity.success ? parsedActivity.data : undefined;
  const activity = discovery ? undefined : recordedActivity;
  const args = record(operation ? decode(envelope?.arguments) : parameters);
  const metadata = toolMetadata(identity);
  const safeInput = callPresenters.safeInput([tool, identity, activity?.identity], args);
  if (safeInput && activity) {
    activity.target = safeInput.target;
    delete activity.query;
  }
  const activityTitle = localizedAssetField(activity, 'name', language);
  const activityName =
    opaqueTool && activityTitle.includes(opaqueTool)
      ? undefined
      : readableToolName(activityTitle, language);
  const toolDisplay =
    recordedActivity?.toolDisplay ?? (parsedDisplay.success ? parsedDisplay.data : undefined);
  const reportedVerdict =
    activity?.outcome ?? sessionActivitySchema.shape.outcome.safeParse(payload.toolOutcome).data;
  const pluginLabel = plugin?.label?.(operation, language);
  const sealedAction = sessionActivitySchema.shape.action.safeParse(payload.toolActivity).data;
  // Historical snapshots could carry the generic action before a tool had a declaration.
  const recordedAction =
    activity?.action === 'tool' ? sealedAction : (activity?.action ?? sealedAction);
  const activityAction = recordedAction ?? metadata?.activity;
  const webTarget = args?.url ?? activity?.target;
  const raw = typeof payload.status === 'string' ? payload.status.toLowerCase() : '';
  const reportedSuccess = ['succeeded', 'completed', 'ok'].includes(raw);
  const observation = record(producerValue?.observation);
  const confirmedPage =
    activityAction === 'webOpen' &&
    producerValue?.opened === true &&
    typeof record(producerValue.navigation)?.url === 'string' &&
    Array.isArray(observation?.parts) &&
    observation.parts.some((part: unknown) => {
      const nodes = record(part)?.nodes;
      return Array.isArray(nodes) && nodes.length > 0;
    });
  const declaredAction =
    activityAction === 'webOpen' &&
    (reportedSuccess ? !confirmedPage : typeof webTarget !== 'string' || !webTarget.trim())
      ? 'tool'
      : activityAction;
  const recordedFileAction = projectFileActivity(identity);
  const fileActivity =
    !declaredAction || declaredAction === recordedFileAction ? recordedFileAction : undefined;
  const label =
    (metadata?.label
      ? interfaceCopy(
          metadata.temporaryLabel && (args?.temporary === true || producerValue?.temporary === true)
            ? metadata.temporaryLabel
            : metadata.label,
          {},
          language
        )
      : undefined) ??
    (identity === 'model.generate'
      ? names[identity]
        ? interfaceCopy(names[identity], {}, language)
        : undefined
      : undefined) ??
    pluginLabel ??
    (fileActivity && !toolDisplay ? interfaceCopy(names[identity]!, {}, language) : undefined) ??
    (activity
      ? activity.action === 'tool'
        ? toolDisplay
          ? toolDisplayLabel(toolDisplay, language, identity.startsWith('app.'))
          : ((names[identity] ? interfaceCopy(names[identity], {}, language) : undefined) ??
            activityName ??
            humanTitle ??
            mcpLabel ??
            fallbackToolLabel(tool, language))
        : interfaceCopy(activityLabels[activity.action][0], {}, language)
      : preparingPlugin
        ? interfaceCopy('准备可用工具', {}, language)
        : preparingSkill
          ? interfaceCopy('准备操作指南', {}, language)
          : toolDisplay
            ? toolDisplayLabel(toolDisplay, language, identity.startsWith('app.'))
            : ((names[identity] ? interfaceCopy(names[identity], {}, language) : undefined) ??
              humanTitle ??
              mcpLabel ??
              fallbackToolLabel(tool, language)));
  const semanticAction = declaredAction ?? fileActivity;
  const category = discovery
    ? 'discovery'
    : identity === 'model.generate'
      ? 'model'
      : metadata?.preserveCategory && metadata.category
        ? metadata.category
        : semanticAction
          ? activityLabels[semanticAction][1]
          : preparingPlugin
            ? 'plugin'
            : preparingSkill
              ? 'read'
              : (metadata?.category ??
                callPresenters.category(identity) ??
                (['read_file', 'session.resource.read'].includes(identity)
                  ? 'read'
                  : ['write_file', 'apply_patch'].includes(identity)
                    ? 'edit'
                    : identity === 'exec_command'
                      ? 'command'
                      : raw === 'waiting_question'
                        ? 'question'
                        : identity.startsWith('session.delegat')
                          ? 'team'
                          : 'tool'));
  const approval = record(payload.approval);
  const statusPresentation = callPresenters.status(payload, language);
  const browserOpenFailed = activityAction === 'webOpen' && producerValue?.opened === false;
  const producerFailed = metadata?.failed?.(producerValue);
  const dispatchStatus: CallStatus = statusPresentation?.completed
    ? 'completed'
    : raw === 'superseded'
      ? 'superseded'
      : reportedSuccess
        ? (nativeOutput?.isError === true && !reportedVerdict) ||
          mcp?.state === 'tool-error' ||
          producerFailed ||
          browserOpenFailed
          ? 'failed'
          : 'succeeded'
        : ['failed', 'error', 'rejected', 'refused'].includes(raw)
          ? 'failed'
          : ['canceled', 'cancelled'].includes(raw)
            ? 'cancelled'
            : raw === 'external-unknown'
              ? 'unknown'
              : approval?.status === 'pending' || raw === 'waiting_question'
                ? 'waiting'
                : ['running', 'intended', 'dispatched', 'pending'].includes(raw) ||
                    payload.lastEventType === 'call.started'
                  ? 'running'
                  : 'unknown';
  const operationResult =
    dispatchStatus === 'succeeded'
      ? callPresenters.outcome({
          tool,
          identity,
          external: !!payload.externalActivity,
          value: producerValue,
          ref: args?.ref,
          language
        })
      : undefined;
  const status: CallStatus = operationResult?.status ?? dispatchStatus;
  const handedOff = operationResult?.handedOff === true;
  let input =
    operation && envelope && Object.hasOwn(envelope, 'arguments')
      ? decode(envelope.arguments)
      : parameters;
  if (safeInput) input = safeInput.input;
  let output = pluginReceipt ? pluginReceipt.output : decodedOutput;
  const nativeError =
    nativeOutput?.isError === true ? record(nativeOutput.error)?.message : undefined;
  const error =
    receipt?.error ??
    nativeError ??
    receipt?.reason ??
    (browserOpenFailed ? record(producerValue.error)?.message : undefined);
  const errorInfo = record(record(nativeOutput?.error)?.info);
  const errorCode = errorInfo?.code;
  const failureCode = typeof errorCode === 'string' ? errorCode : undefined;
  const duplicateWithheld =
    payload.attemptCount === 0 && failureCode === 'PRIOR_EFFECT_UNCONFIRMED';
  const reused =
    status === 'succeeded' &&
    payload.attemptCount === 0 &&
    producerValue?.previouslyApplied === true;
  const fileFailure =
    status === 'failed'
      ? callPresenters.failure(identity, error, failureCode, isApplicationAuthorizationFailure)
      : undefined;
  const toolUnavailable =
    identity !== 'model.generate' &&
    (errorCode === 'UNKNOWN_TOOL' ||
      error === 'native_tool_pin_required' ||
      (typeof error === 'string' && /^(?:unknown tool|未知工具) "/.test(error)));
  if (!pluginReceipt && nativeOutput && typeof nativeOutput.isError === 'boolean') {
    output = nativeOutput.isError
      ? undefined
      : Object.hasOwn(nativeOutput, 'value')
        ? nativeOutput.value
        : nativeOutput.content;
  }
  // Discovery receipts include callable schemas and instructions for the next model step.
  const query = discovery ? (recordedActivity?.query ?? args?.query) : undefined;
  const discoveryQuery = typeof query === 'string' ? clip(query, 200) : undefined;
  const detail = catalogDetailTools.includes(identity) ? record(output) : undefined;
  const name = Array.isArray(detail?.items) ? record(detail.items[0])?.name : undefined;
  const discoverySummary =
    discovery && status === 'succeeded'
      ? detail?.revisionChanged === true
        ? interfaceCopy('资源版本已变更', {}, language)
        : typeof name === 'string'
          ? clip(name, 120)
          : discoveryResult(output, language)
      : undefined;
  if (discovery) {
    input = discoveryQuery ? { query: discoveryQuery } : undefined;
    output = discoverySummary;
  }
  const callResult = output;
  if (mcp) output = mcpOutput(mcp.result);
  const contents = metadata?.contents?.(input, output, language);
  if (contents) ({ input, output } = contents);
  const { surfaceStreams, surfaceActions } = contents ?? {};
  const pluginView = plugin?.present?.(input, output, operation, status, language);
  if (pluginView) {
    input = pluginView.input;
    output = pluginView.output;
  }
  const { documentFacts, documentText, renderPreview, rowDisplay } = pluginView ?? {};
  const requestFailure = plugin?.requestFailure?.(receipt?.error, language);
  if (identity === 'model.generate') {
    // Model dispatch envelopes contain full tool schemas and provider wire
    // metadata, not user-authored tool arguments. Keep those in diagnostics.
    input =
      envelope && typeof envelope.round === 'number' ? { 生成轮次: envelope.round + 1 } : undefined;
    const response = record(output);
    output = response
      ? typeof response.text === 'string'
        ? response.text
        : typeof response.content === 'string'
          ? response.content
          : undefined
      : output;
  }
  const inputFields = record(input);
  const target =
    inputFields?.path ??
    inputFields?.filePath ??
    inputFields?.command ??
    inputFields?.script ??
    inputFields?.query ??
    (category === 'web' ? inputFields?.url : undefined);
  const resultFields = record(output);
  let fileSubject: string | undefined;
  let matchSummary: string | undefined;
  if (fileActivity) {
    const path = inputFields?.path ?? inputFields?.prefix ?? activity?.target;
    const scope = typeof path === 'string' ? path : '';
    const query = activity?.query ?? inputFields?.pattern ?? inputFields?.query;
    fileSubject =
      typeof query === 'string' ? [scope, `“${query}”`].filter(Boolean).join(' ') : scope;
    if (!fileSubject && metadata?.file === 'list') fileSubject = '.';
    if (status === 'succeeded' || status === 'completed') {
      const range = record(resultFields?.lineRange);
      if (
        scope &&
        fileActivity === 'fileRead' &&
        typeof range?.start === 'number' &&
        Number.isSafeInteger(range.start) &&
        range.start >= 1 &&
        typeof range.end === 'number' &&
        Number.isSafeInteger(range.end) &&
        range.end >= range.start
      ) {
        fileSubject = scope + ':' + range.start + (range.end > range.start ? '–' + range.end : '');
      }
      matchSummary = metadata?.matches?.(resultFields, language);
      if (matchSummary && resultFields?.truncated === true)
        matchSummary += interfaceCopy('（已截断）', {}, language);
    }
  }
  const verdict = status === 'succeeded' && !handedOff ? reportedVerdict : undefined;
  const shortResult =
    typeof output === 'string'
      ? output
      : typeof resultFields?.text === 'string'
        ? resultFields.text
        : undefined;
  const summary =
    typeof target === 'string'
      ? target.replace(/\s+/g, ' ').slice(0, 110)
      : identity !== 'model.generate' && shortResult
        ? shortResult.replace(/\s+/g, ' ').slice(0, 110)
        : undefined;
  // Lines a file mutation added and removed, as the file owner reported them.
  const changeStat = lineChangesSchema.safeParse(record(output)?.changes);
  const role = callPresentationRole(payload);
  return {
    role,
    label,
    provider:
      toolDisplay && identity !== 'model.generate'
        ? toolProviderName(toolDisplay, language, identity.startsWith('app.'))
        : undefined,
    category,
    rowDisplay,
    showsCompletionStatus:
      reused ||
      handedOff ||
      !!operationResult?.label ||
      !!verdict ||
      (category === 'tool' && (!!plugin || !!toolDisplay || !!mcpLabel)),
    renderPreview,
    activity,
    activityAction: semanticAction,
    subject: fileActivity
      ? fileSubject
      : pluginView
        ? pluginView.subject
        : activity
          ? [
              [
                label,
                toolDisplay ? localizedAsset(toolDisplay, language).name : '',
                toolDisplay ? localizedAssetField(toolDisplay, 'operation', language) : ''
              ].includes(activityName ?? '')
                ? undefined
                : activityName,
              metadata?.hideActivityTarget ||
              metadata?.skill ||
              (activity.result && activity.action === 'normalize')
                ? undefined
                : activity.target,
              // Search text is an argument, never the catalog name of a tool.
              activity.query ? `“${activity.query}”` : undefined
            ]
              .filter(Boolean)
              .join(' ')
          : typeof target === 'string'
            ? discoveryQuery
              ? `“${discoveryQuery}”`
              : summary
            : undefined,
    resultSummary: verdict
      ? localizedAssetField(verdict, 'summary', language) || undefined
      : fileActivity
        ? matchSummary
        : (discoverySummary ?? activity?.result),
    resultTone: operationResult?.tone ?? verdict?.tone,
    resultUnconfirmed:
      handedOff ||
      operationResult?.tone === 'warning' ||
      verdict?.tone === 'warning' ||
      producerValue?.ok === false,
    permissionNotice:
      role === 'call' && identity !== 'model.generate'
        ? callPermissionNotice(payload, receipt, language)
        : undefined,
    summary,
    identity,
    status,
    duplicateWithheld,
    statusLabel:
      (reused && interfaceCopy('已核对，未重发', {}, language)) ||
      operationResult?.label ||
      (handedOff && interfaceCopy('已交给系统处理', {}, language)) ||
      (verdict && localizedAssetField(verdict, 'label', language)) ||
      (statusPresentation?.label ??
        {
          running: interfaceCopy('执行中', {}, language),
          completed: interfaceCopy('已结束', {}, language),
          succeeded: interfaceCopy('已完成', {}, language),
          failed: duplicateWithheld
            ? interfaceCopy('未发送', {}, language)
            : interfaceCopy('执行失败', {}, language),
          cancelled: interfaceCopy('已取消', {}, language),
          unknown: interfaceCopy('结果待核对', {}, language),
          waiting: interfaceCopy('等待回应', {}, language),
          superseded: interfaceCopy('已由新输入接续', {}, language)
        }[status]),
    input,
    inputPresentation: plugin?.inputPresentation
      ? plugin.inputPresentation(input, language)
      : (discoveryQuery ?? input),
    output: reused ? interfaceCopy('原操作已生效，本次没有重发。', {}, language) : output,
    callResult,
    changeStat: changeStat.success ? changeStat.data : undefined,
    documentFacts,
    documentText,
    surfaceStreams,
    surfaceActions,
    hasOutput: output !== null && output !== undefined,
    // Translate known refusals; keep the raw receipt for diagnostics and do
    // not infer a failure from the requested tool name or its arguments.
    failureCode,
    localFileAction: fileFailure?.localFileAction,
    publicFailure: fileFailure
      ? interfaceCopy(fileFailure.message, {}, language)
      : (requestFailure ?? metadata?.publicFailure?.(errorInfo?.name, nativeError)),
    error: toolUnavailable
      ? interfaceCopy('本次调用未匹配到可执行工具，未执行该操作。', {}, language)
      : (requestFailure ?? error),
    truncated: receipt?.truncated === true,
    technical: receiptValue
  };
}
export function formatCallValue(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? '';
}

/** Group independent siblings only across overlapping spans. Prefer child call evidence
 * to delegation lifetimes, which also include time spent waiting for dispatch. */
export function delegationGroups(
  items: readonly { itemId: string; parentItemId: string | null; payload: unknown }[]
) {
  type Branch = {
    id: string;
    delegationId: string;
    waits: readonly unknown[];
    start: number;
    end: number;
  };
  const observed = new Map<string, { start: number; end: number }>();
  for (const item of items) {
    const p = record(item.payload);
    if (typeof p?.runId !== 'string' || typeof p.callId !== 'string') continue;
    const start = Date.parse(String(p.timelineAt));
    if (!Number.isFinite(start)) continue;
    const settled = Date.parse(String(p.settledAt));
    const end = Number.isFinite(settled) ? settled : start;
    const previous = observed.get(p.runId);
    observed.set(
      p.runId,
      previous
        ? { start: Math.min(previous.start, start), end: Math.max(previous.end, end) }
        : { start, end }
    );
  }
  const parents = new Map<string, Branch[]>();
  for (const item of items) {
    const p = record(item.payload);
    if (
      typeof p?.delegationId !== 'string' ||
      !(p.parentRunId || item.parentItemId || p.sourceInputSeq != null)
    )
      continue;
    const key = JSON.stringify([p.parentRunId, item.parentItemId, p.sourceInputSeq]);
    const waits = p.waitFor ?? record(decode(p.detail))?.waitFor;
    const execution = typeof p.childRunId === 'string' ? observed.get(p.childRunId) : undefined;
    const start = execution?.start ?? Date.parse(String(p.createdAt));
    const ended = ['settled', 'failed', 'canceled', 'succeeded'].includes(
      String(p.delegationState ?? p.status)
    );
    const branch = {
      id: item.itemId,
      delegationId: p.delegationId,
      waits: Array.isArray(waits) ? waits : [],
      start,
      end: ended ? (execution?.end ?? Date.parse(String(p.updatedAt))) : Infinity
    };
    const list = parents.get(key);
    if (list) list.push(branch);
    else parents.set(key, [branch]);
  }
  const groups = new Map<string, string>();
  for (const siblings of parents.values()) {
    const cohorts: Branch[][] = [];
    for (const branch of siblings.sort((a, b) => a.start - b.start)) {
      const group = cohorts.find((list) =>
        list.every(
          (peer) =>
            !peer.waits.includes(branch.delegationId) &&
            !branch.waits.includes(peer.delegationId) &&
            ((!Number.isFinite(branch.start) &&
              !Number.isFinite(peer.start) &&
              branch.end === Infinity &&
              peer.end === Infinity) ||
              (peer.start < branch.end && branch.start < peer.end))
        )
      );
      if (group) group.push(branch);
      else cohorts.push([branch]);
    }
    for (const group of cohorts)
      if (group.length > 1) for (const branch of group) groups.set(branch.id, group[0]!.id);
  }
  return groups;
}

export function parallelDelegations(items: Parameters<typeof delegationGroups>[0]): Set<string> {
  return new Set(delegationGroups(items).keys());
}

interface CallHierarchyIndex {
  byParent: Map<string, number[]>;
  indicesById: Map<string, number[]>;
}

const callHierarchyCache = new WeakMap<
  readonly { itemId: string; parentItemId: string | null }[],
  CallHierarchyIndex
>();

function callHierarchyIndex(
  all: readonly { itemId: string; parentItemId: string | null }[]
): CallHierarchyIndex {
  let cached = callHierarchyCache.get(all);
  if (cached) return cached;
  const byParent = new Map<string, number[]>();
  const indicesById = new Map<string, number[]>();
  for (let index = 0; index < all.length; index++) {
    const item = all[index]!;
    const idIndices = indicesById.get(item.itemId);
    if (idIndices) idIndices.push(index);
    else indicesById.set(item.itemId, [index]);
    if (item.parentItemId) {
      const children = byParent.get(item.parentItemId);
      if (children) children.push(index);
      else byParent.set(item.parentItemId, [index]);
    }
  }
  cached = { byParent, indicesById };
  callHierarchyCache.set(all, cached);
  return cached;
}

export function callFamily<T extends { itemId: string; parentItemId: string | null }>(
  roots: readonly T[],
  all: readonly T[]
): T[] {
  if (!roots.length || !all.length) return [];
  const { byParent, indicesById } = callHierarchyIndex(all);
  const included = new Set<string>();
  const queue: string[] = [];
  for (const root of roots) {
    if (!included.has(root.itemId)) {
      included.add(root.itemId);
      queue.push(root.itemId);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const childIndices = byParent.get(queue[head]!);
    if (!childIndices) continue;
    for (const childIndex of childIndices) {
      const childId = all[childIndex]!.itemId;
      if (!included.has(childId)) {
        included.add(childId);
        queue.push(childId);
      }
    }
  }
  const matchedIndices: number[] = [];
  for (const id of included) {
    const indices = indicesById.get(id);
    if (indices) matchedIndices.push(...indices);
  }
  matchedIndices.sort((a, b) => a - b);
  return matchedIndices.map((index) => all[index]!);
}

const EMPTY_DIRECT_CHILDREN: readonly never[] = Object.freeze([]);
const directCallChildCache = new WeakMap<
  readonly { itemId: string; parentItemId: string | null; kind?: string }[],
  Map<string, unknown[]>
>();

/** Group direct child calls by parent once per ordered array so sibling subtrees resolve in O(1). */
export function directCallChildren<
  T extends { itemId: string; parentItemId: string | null; kind?: string }
>(parentItemId: string, all: readonly T[]): readonly T[] {
  let byParent = directCallChildCache.get(all);
  if (!byParent) {
    byParent = new Map<string, T[]>();
    for (const row of all) {
      if (row.kind !== 'call' || !row.parentItemId) continue;
      const bucket = byParent.get(row.parentItemId);
      if (bucket) bucket.push(row);
      else byParent.set(row.parentItemId, [row]);
    }
    directCallChildCache.set(all, byParent);
  }
  return (byParent.get(parentItemId) as readonly T[] | undefined) ?? EMPTY_DIRECT_CHILDREN;
}
