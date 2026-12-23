import { desktopFileFailure } from '@keeco/plugins/system-shared/desktop-file-copy';
import { capabilityNames as names } from '@keeco/shared/pluginUI/capabilityNames';
import {
  deviceJobOutcome,
  recordedDeviceInput
} from '@keeco/plugins/system-shared/recorded-device';
export { capabilityName } from '@keeco/shared/pluginUI/capabilityNames';
import { clip, record, decodeCallValue } from '@keeco/shared/pluginUI/callValues';
export { record, decodeCallValue } from '@keeco/shared/pluginUI/callValues';
import { z } from 'zod';
import {
  officeCallReceipt,
  officeInputPresentation,
  officeOperationLabel,
  officeProviderName,
  officeRequestFailure,
  presentOfficeCall
} from '@keeco/plugins/documents/client/sessionCall';
export {
  officeArtifactReceipt,
  officeCallReceipt,
  officeDocumentName,
  officeFileName,
  officeTargetName,
  savedPageMessages
} from '@keeco/plugins/documents/client/sessionCall';
import { catalogDiscoveryTools, catalogDetailTools, localizedAssetField } from '@keeco/contracts';
import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { authoringOperationLabel } from '@keeco/shared/authoringOperationLabel';
import { currentCapabilityId, migrateToolDisplay, readSessionActivityText } from '@keeco/contracts';

import { localizedAsset, type AssetLocalization } from '@keeco/contracts';
import {
  projectFileActivity,
  sessionActivitySchema,
  externalAgentNames,
  type ExternalAgentProvider,
  type SessionActivity
} from '@keeco/contracts';
import { resourceVersionLabel } from '../../shared/domain/artifactPayload';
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

/** Files a whole-content write creates or replaces, and anchors a precise edit applies. */
const WRITE_TOOLS = ['files.write', 'write_file', 'workspace.files.write'];
const EDIT_TOOLS = ['workspace.files.edit', 'apply_patch'];
const REMOVE_TOOLS = ['workspace.files.remove', 'workspace.files.remove_node'];

/** KeeCo project tools keep their meaning when a live payload carries no session activity
 * yet and DSH files them under generic tool use. */
const CHANGE_TOOLS = [...WRITE_TOOLS, ...EDIT_TOOLS, ...REMOVE_TOOLS];
const EXPLORE_TOOLS = [
  'workspace.files.read',
  'project.material.read',
  'workspace.files.list',
  'workspace.files.glob',
  'workspace.files.search'
];
const RUN_TOOLS = ['project.process.run'];
/** Receipts recorded before these producers declared their activity. */
const legacyWebActivities = new Map<string, SessionActivity['action']>([
  ['browser.open', 'webOpen'],
  ['browser.observe', 'webRead'],
  ['browser.read', 'webRead'],
  ['research.fetch', 'webRead']
]);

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
  if (view.activityAction === 'memoryRead' || view.identity === 'memory.read')
    return { clause: 'explore', generic: true };
  if (['read_image', 'view_image'].includes(view.identity))
    return { clause: 'explore', generic: false };
  if (['bash', 'pwsh', 'write_stdin', 'run_code', 'cua_run_code'].includes(view.identity))
    return { clause: 'run', generic: false };
  if (CHANGE_TOOLS.includes(view.identity)) return { clause: 'change', generic: true };
  if (EXPLORE_TOOLS.includes(view.identity)) return { clause: 'explore', generic: true };
  if (RUN_TOOLS.includes(view.identity)) return { clause: 'run', generic: true };
  return undefined;
}

/** A call whose subject is one file: a read or a change, before or after its activity arrives. */
export function callFileCategory(
  view: ReturnType<typeof presentCall>
): 'read' | 'edit' | undefined {
  if (callClause(view)?.clause === 'change') return 'edit';
  return view.category === 'read' ||
    ['workspace.files.read', 'project.material.read'].includes(view.identity)
    ? 'read'
    : undefined;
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
    return REMOVE_TOOLS.includes(view.identity)
      ? phrase('正在删除', '已删除')
      : WRITE_TOOLS.includes(view.identity)
        ? phrase('正在写入', '已写入')
        : phrase('正在编辑', '已编辑');
  if (clause.clause === 'run') return phrase('正在执行', '已执行');
  // Browsing a folder keeps its own name: it lists a place rather than looks something up.
  if (view.identity === 'workspace.files.list') return view.label;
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
export function externalActivityName(payload: unknown): string {
  const provider = record(record(payload)?.externalActivity)?.provider;
  return typeof provider === 'string' && Object.hasOwn(externalAgentNames, provider)
    ? externalAgentNames[provider as ExternalAgentProvider]
    : interfaceCopy('外部智能体');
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
    // A failed finalization remains visible for diagnosis and recovery.
    (payload?.tool === 'agent.finish' && payload?.status === 'succeeded') ||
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
  const alias = officeProviderName(name);
  if (alias) return alias;
  if (!name || /^(?:plugin\.|[\w-]+:)|^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(name)) return undefined;
  return name;
}
function fallbackToolLabel(tool: string | undefined, language: string): string {
  const memory = /^external\.(codex|claude-code)\.memory\.(read|write)$/.exec(tool ?? '');
  if (memory)
    return `${externalAgentNames[memory[1] as ExternalAgentProvider]} ${interfaceCopy(memory[2] === 'read' ? '读取记忆' : '更新记忆', {}, language)}`;

  const external = /^external\.([\w-]+)\.(run|status)$/.exec(tool ?? '');
  if (external && Object.hasOwn(externalAgentNames, external[1]!)) {
    const name = externalAgentNames[external[1] as ExternalAgentProvider];
    return `${name} ${external[2] === 'run' ? interfaceCopy('执行任务', {}, language) : interfaceCopy('查看连接状态', {}, language)}`;
  }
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
// Localize known authoring display metadata, including persisted older events.
// Protocol identities and raw receipts remain unchanged.
function toolProviderName(source: unknown, language: string, application = false): string {
  const display = { provider: localizedAssetField(source, 'provider', language).trim() };
  if (application) return display.provider;
  if (['数据', '数据插件', '灵玑 • DataMind'].includes(display.provider)) return 'DataMind';
  if (language.startsWith('en')) return display.provider;
  const providers: Record<string, string> = {
    'Agent Creator': interfaceCopy('创建智能体', {}, language),
    'Skill Creator': interfaceCopy('创建技能', {}, language),
    'Agent Optimizer': interfaceCopy('优化智能体', {}, language),
    'Skill Optimizer': interfaceCopy('优化技能', {}, language),
    'Automation Creator': interfaceCopy('创建定时任务', {}, language)
  };
  return providers[display.provider] ?? display.provider;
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
  if (Object.values(externalAgentNames).includes(display.provider))
    return `${display.provider} · ${display.operation}`;
  const provider = toolProviderName(source, language);
  if (
    [
      'Agent Creator',
      'Skill Creator',
      'Agent Optimizer',
      'Skill Optimizer',
      'Automation Creator'
    ].includes(display.provider)
  ) {
    return `${provider} · ${authoringOperationLabel(display.operation, language) ?? display.operation}`;
  }
  return provider ? `${provider} · ${display.operation}` : display.operation;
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
  const officeReceipt = officeCallReceipt(payload);
  const parameters = officeReceipt?.parameters ?? decode(receipt?.parameters);
  const envelope = record(parameters);
  const operation = typeof envelope?.operation === 'string' ? envelope.operation : undefined;
  const tool = typeof payload.tool === 'string' ? payload.tool : undefined;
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
  const safeInput = recordedDeviceInput([tool, identity, activity?.identity], args);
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
  const office = Boolean(officeReceipt);
  const officeLabel = office ? officeOperationLabel(operation, language) : undefined;
  const sealedAction = sessionActivitySchema.shape.action.safeParse(payload.toolActivity).data;
  // Historical snapshots could carry the generic action before a tool had a declaration.
  const recordedAction =
    activity?.action === 'tool' ? sealedAction : (activity?.action ?? sealedAction);
  const activityAction = recordedAction ?? legacyWebActivities.get(identity);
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
  const skillRevisionRead = identity === 'skills-admin.get_skill_revision';
  const label =
    (identity === 'model.generate'
      ? names[identity]
        ? interfaceCopy(names[identity], {}, language)
        : undefined
      : undefined) ??
    officeLabel ??
    (fileActivity && !toolDisplay ? interfaceCopy(names[identity]!, {}, language) : undefined) ??
    (skillRevisionRead
      ? interfaceCopy('读取技能版本', {}, language)
      : activity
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
      : skillRevisionRead
        ? 'read'
        : semanticAction
          ? activityLabels[semanticAction][1]
          : preparingPlugin
            ? 'plugin'
            : preparingSkill
              ? 'read'
              : identity === 'model.generate'
                ? 'model'
                : identity.startsWith('memory.')
                  ? 'memory'
                  : ['web.search', 'knowledge.retrieve', 'files.scan'].includes(identity)
                    ? 'search'
                    : identity === 'web.fetch'
                      ? 'web'
                      : ['files.read', 'read_file', 'skill.read', 'session.resource.read'].includes(
                            identity
                          )
                        ? 'read'
                        : ['files.write', 'write_file', 'apply_patch'].includes(identity)
                          ? 'edit'
                          : [
                                'exec_command',
                                'shell.execute',
                                'shell.run',
                                'shell.wait',
                                'shell.stop'
                              ].includes(identity)
                            ? 'command'
                            : raw === 'waiting_question'
                              ? 'question'
                              : identity.startsWith('session.delegat')
                                ? 'team'
                                : 'tool';
  const approval = record(payload.approval);
  const externalResult = payload.externalActivity ? record(payload.externalResult) : undefined;
  const exited =
    externalResult?.outcome === 'nonzero_exit' && Number.isSafeInteger(externalResult.exitCode);
  // Earlier producer receipts kept the knowledge result but lost its outer failure flag.
  const browserOpenFailed = activityAction === 'webOpen' && producerValue?.opened === false;
  const knowledge = identity === 'knowledge.brief' || identity === 'knowledge.video';
  const incompleteKnowledge = knowledge && producerValue?.status === 'incomplete';
  const dispatchStatus: CallStatus = exited
    ? 'completed'
    : raw === 'superseded'
      ? 'superseded'
      : reportedSuccess
        ? (nativeOutput?.isError === true && !reportedVerdict) ||
          mcp?.state === 'tool-error' ||
          incompleteKnowledge ||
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
  const deviceJob =
    dispatchStatus === 'succeeded'
      ? deviceJobOutcome(tool, producerValue, args?.ref, language)
      : undefined;
  // Successful dispatch can return a cancellation or failure. Only the registered
  // phone tool's own receipt describes this operation, never a queried object's state.
  const deviceStatus =
    dispatchStatus === 'succeeded' &&
    !deviceJob &&
    !payload.externalActivity &&
    tool === identity &&
    tool.startsWith('device.') &&
    Object.hasOwn(mobileDeviceActions, tool.slice('device.'.length))
      ? producerValue?.status
      : undefined;
  const status: CallStatus =
    deviceStatus === 'failed' || deviceStatus === 'cancelled'
      ? deviceStatus
      : deviceStatus === 'pending'
        ? 'unknown'
        : dispatchStatus;
  const handedOff = deviceStatus === 'opened';
  let input =
    operation && envelope && Object.hasOwn(envelope, 'arguments')
      ? decode(envelope.arguments)
      : parameters;
  if (safeInput) input = safeInput.input;
  let output = officeReceipt ? officeReceipt.output : decodedOutput;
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
  const fileFailure =
    status === 'failed'
      ? desktopFileFailure(identity, error, failureCode, isApplicationAuthorizationFailure)
      : undefined;
  const toolUnavailable =
    identity !== 'model.generate' &&
    (errorCode === 'UNKNOWN_TOOL' ||
      error === 'native_tool_pin_required' ||
      (typeof error === 'string' && /^unknown tool "/.test(error)));
  if (!office && nativeOutput && typeof nativeOutput.isError === 'boolean') {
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
  let surfaceStreams: string[] | undefined;
  let surfaceActions: { label: string; ttlMs?: number }[] | undefined;
  if (identity === 'session.surface.publish') {
    const fields = record(input);
    const components = Array.isArray(fields?.components) ? fields.components : [];
    surfaceStreams = components.flatMap((component) => {
      const value = record(component);
      return value?.component === 'a2ui' && typeof value.jsonl === 'string' ? [value.jsonl] : [];
    });
    const remaining = components.filter((component) => record(component)?.component !== 'a2ui');
    const actions = Array.isArray(fields?.actions) ? fields.actions : [];
    const summary: Record<string, unknown> = {};
    if (remaining.length) summary['界面内容'] = remaining;
    surfaceActions = actions.flatMap((action) => {
      const value = record(action);
      return typeof value?.label === 'string'
        ? [
            {
              label: value.label,
              ...(typeof value.ttlMs === 'number' ? { ttlMs: value.ttlMs } : {})
            }
          ]
        : [];
    });
    input = Object.keys(summary).length ? summary : undefined;
    // The published surface is rendered in the timeline. Its locator and
    // concurrency revision are not another visible result.
    const result = record(output);
    if (result) {
      const contents = Object.fromEntries(
        Object.entries(result).filter(([key]) => !['surfaceId', 'dataRevision'].includes(key))
      );
      output = Object.keys(contents).length ? contents : undefined;
    }
  }
  const resourceCall = ['session.resource.read', 'session.resource.link'].includes(identity);
  if (resourceCall) {
    const args = record(input);
    const fields = record(output);
    // These tools return owner/ledger envelopes. Only their resource contents
    // and useful version/pagination facts belong in the conversation.
    const resourceInput: Record<string, unknown> = {};
    if (typeof args?.versionRef === 'string')
      resourceInput['版本'] = resourceVersionLabel(args.versionRef);
    if (typeof args?.offset === 'number') resourceInput['读取起点'] = args.offset;
    if (args?.relation === 'working_set')
      resourceInput['用途'] = interfaceCopy('参考资料', {}, language);
    if (args?.relation === 'artifact_delivery')
      resourceInput['用途'] = interfaceCopy('产物', {}, language);
    input = Object.keys(resourceInput).length ? resourceInput : undefined;
    if (identity === 'session.resource.read' && fields) {
      const contents: Record<string, unknown> = {};
      if (typeof fields.text === 'string') contents['内容'] = fields.text;
      for (const [key, label] of Object.entries({
        contentLength: interfaceCopy('文件大小（字节）', {}, language),
        offset: interfaceCopy('读取起点', {}, language),
        totalCharacters: interfaceCopy('总字符数', {}, language),
        nextOffset: interfaceCopy('后续读取起点', {}, language)
      })) {
        if (typeof fields[key] === 'number') contents[label] = fields[key];
      }
      if (fields.requiresDocumentTool === true)
        contents['阅读方式'] = interfaceCopy('使用文档工具读取', {}, language);
      output = Object.keys(contents).length ? contents : undefined;
    } else if (fields) {
      // The resource notice/artifact card already represents the actual link.
      output = undefined;
    }
  }
  if (identity === 'skill.read') {
    input = undefined;
    const fields = record(output);
    if (fields) {
      output =
        typeof fields.text === 'string'
          ? fields.text
          : Array.isArray(fields.skills)
            ? { 可用技能数量: fields.skills.length }
            : undefined;
    }
  }
  if (skillRevisionRead) {
    // Version locators and content hashes belong to the retained receipt.
    // Render only instruction text actually returned by this revision read.
    input = undefined;
    const revision = record(record(output)?.revision);
    const instruction = record(revision?.manifest)?.instructionTemplate;
    if (typeof instruction === 'string') {
      output = instruction;
    } else if (revision) {
      const facts: Record<string, unknown> = {};
      if (typeof revision.revisionNumber === 'number') facts['平台版本'] = revision.revisionNumber;
      if (typeof revision.revoked === 'boolean') facts['已撤销'] = revision.revoked;
      output = Object.keys(facts).length ? facts : undefined;
    }
  }
  const documentResult = office
    ? presentOfficeCall(input, output, operation, status, language)
    : undefined;
  if (documentResult) {
    input = documentResult.input;
    output = documentResult.output;
  }
  const { documentFacts, documentText, renderPreview, rowDisplay } = documentResult ?? {};
  const requestFailure = office ? officeRequestFailure(receipt?.error, language) : undefined;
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
    if (!fileSubject && identity === 'workspace.files.list') fileSubject = '.';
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
      const matches =
        identity === 'workspace.files.glob'
          ? resultFields?.paths
          : identity === 'workspace.files.search'
            ? resultFields?.hits
            : undefined;
      if (Array.isArray(matches)) {
        matchSummary =
          identity === 'workspace.files.glob'
            ? interfaceCopy('{{v0}} 个文件', { v0: matches.length }, language)
            : interfaceCopy('{{v0}} 个匹配{{v1}}', { v0: matches.length, v1: '' }, language);
        if (resultFields?.truncated === true)
          matchSummary += interfaceCopy('（已截断）', {}, language);
      }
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
    officeOperation: office ? operation : undefined,
    rowDisplay,
    showsCompletionStatus:
      handedOff ||
      !!deviceJob ||
      !!verdict ||
      (category === 'tool' && (office || !!toolDisplay || !!mcpLabel)),
    renderPreview,
    activity,
    activityAction: semanticAction,
    subject: fileActivity
      ? fileSubject
      : office
        ? (documentFacts?.['文件名'] as string | undefined)
        : activity
          ? [
              [
                label,
                toolDisplay ? localizedAsset(toolDisplay, language).name : '',
                toolDisplay ? localizedAssetField(toolDisplay, 'operation', language) : ''
              ].includes(activityName ?? '')
                ? undefined
                : activityName,
              resourceCall ||
              identity === 'skill.read' ||
              skillRevisionRead ||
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
    resultTone: deviceJob?.tone ?? verdict?.tone,
    resultUnconfirmed:
      handedOff ||
      deviceJob?.tone === 'warning' ||
      verdict?.tone === 'warning' ||
      producerValue?.ok === false,
    permissionNotice:
      role === 'call' && identity !== 'model.generate'
        ? callPermissionNotice(payload, receipt, language)
        : undefined,
    summary,
    identity,
    status,
    statusLabel:
      deviceJob?.label ||
      (handedOff && interfaceCopy('已交给系统处理', {}, language)) ||
      (verdict && localizedAssetField(verdict, 'label', language)) ||
      (exited
        ? interfaceCopy(
            '命令结束，退出码 {{code}}',
            { code: String(externalResult?.exitCode) },
            language
          )
        : externalResult?.outcome === 'declined'
          ? interfaceCopy('未获准执行', {}, language)
          : {
              running: interfaceCopy('执行中', {}, language),
              completed: interfaceCopy('已结束', {}, language),
              succeeded: interfaceCopy('已完成', {}, language),
              failed: interfaceCopy('执行失败', {}, language),
              cancelled: interfaceCopy('已取消', {}, language),
              unknown: interfaceCopy('结果待核对', {}, language),
              waiting: interfaceCopy('等待回应', {}, language),
              superseded: interfaceCopy('已由新输入接续', {}, language)
            }[status]),
    input,
    inputPresentation: office
      ? officeInputPresentation(input, language)
      : (discoveryQuery ?? input),
    output,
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
    // The verified producer writes a public reason on line one. The remaining
    // lines may contain partial download links and guidance for the model.
    publicFailure: fileFailure
      ? interfaceCopy(fileFailure.message, {}, language)
      : (requestFailure ??
        (knowledge && errorInfo?.name === 'ReportedToolFailure' && typeof nativeError === 'string'
          ? nativeError.split('\n', 1)[0]
          : undefined)),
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
