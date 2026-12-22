import { approvalFieldLabels } from '@keeco/shared/pluginUI/permissionControl';
import { deviceApproval, deviceOutcome } from './deviceApproval';
import { officeApproval } from '@keeco/plugins/documents/client/sessionCall';
import { automationApproval } from '@keeco/plugins/automation/client/sessionApproval';
export { createdAutomationTaskId } from '@keeco/plugins/automation/client/sessionApproval';
import { textOf, clip } from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  currentCapabilityId,
  externalAgentNames,
  type ExternalAgentProvider,
  type ToolApprovalMode
} from '@keeco/contracts';
import { agentPermissionLabels } from '@keeco/plugins/permission-control/client/options';
/** Pending tool approvals described in the user's terms: what changes, where, and why it asks. */
import type { SessionItemView } from '../session/types';
import {
  decodeCallValue,
  hasPendingApproval,
  presentCall,
  record
} from '../session/callPresentation';

export type ApprovalMode = ToolApprovalMode;

export const approvalModeLabels: Record<ApprovalMode, string> = {
  ...agentPermissionLabels,
  full_access: '完全访问权限'
};

export type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';

const MAX_CHANGES = 4;

function toolFields(input: unknown) {
  const fields = record(input);
  if (!fields) {
    const text = typeof input === 'string' ? input : '';
    return text ? [{ label: '', value: text }] : [];
  }
  return Object.entries(fields).flatMap(([key, value]) => {
    if (!Object.hasOwn(approvalFieldLabels, key) || value === null || typeof value === 'object')
      return [];
    let text = textOf(value);
    if (key === 'repo' && typeof fields.owner === 'string' && fields.owner && text) {
      text = fields.owner + ' / ' + text;
    }
    return text ? [{ label: interfaceCopy(approvalFieldLabels[key]!), value: text }] : [];
  });
}

function reasonOf(mode: ApprovalMode | undefined, effect?: string): string {
  const asked =
    mode === 'always_ask' ? interfaceCopy('你选择了「始终询问」，此类操作会先征得你的同意。') : '';
  return effect ? `${interfaceCopy('{{v0}}。', { v0: effect })}${asked}` : asked;
}

export function describeApproval(
  item: SessionItemView,
  items: readonly SessionItemView[]
): ApprovalRequest | null {
  const request = describeApprovalDetails(item, items);
  const approval = record(record(item.payload)?.approval);
  if (!request) return null;
  const payload = record(item.payload);
  const receipt = record(decodeCallValue(payload?.receipt ?? payload?.detail));
  const parameters = decodeCallValue(receipt?.parameters);
  const name = record(payload?.agentProfile)?.name;
  let reason = request.reason;
  if (request.device && approval?.reason === 'operation-confirmation') {
    if (typeof approval.explanation === 'string' && approval.explanation.trim())
      request.device.reviewNote = approval.explanation;
  } else if (typeof approval?.explanation === 'string' && approval.explanation.trim())
    reason = approval.explanation;
  else if (approval?.reason === 'mandatory-confirmation')
    reason = interfaceCopy('此操作需要逐次确认。') + reason;
  else if (approval?.reason === 'delegation-required')
    reason = interfaceCopy('当前授权未覆盖此次访问。请核对执行者和授权范围。') + reason;
  else if (approval?.reason === 'operation-confirmation' && !reason) {
    if (request.mode === 'on_risk')
      reason = interfaceCopy('此操作等待你确认，具体审查原因未记录。');
    if (request.mode === 'on_demand')
      reason = interfaceCopy('按当前权限级别，修改数据或对外操作前需要确认。');
  }
  return {
    ...request,
    reason,
    ...(typeof name === 'string' ? { executor: name } : {}),
    ...(!record(parameters) ? { unavailable: true } : {})
  };
}

function describeApprovalDetails(
  item: SessionItemView,
  items: readonly SessionItemView[],
  requirePending = true
): ApprovalRequest | null {
  const payload = record(item.payload);
  const approval = record(payload?.approval);
  if (
    (requirePending && !hasPendingApproval(item.payload)) ||
    typeof payload?.runId !== 'string' ||
    typeof payload.callId !== 'string' ||
    typeof approval?.requestDigest !== 'string'
  )
    return null;
  const view = presentCall(item.payload);
  const file = record(view.input);
  const mode =
    typeof approval.mode === 'string' && approval.mode in approvalModeLabels
      ? (approval.mode as ApprovalMode)
      : undefined;
  const device =
    typeof payload.tool === 'string' && payload.tool.startsWith('device.')
      ? deviceApproval(payload.tool, decodeCallValue(record(view.technical)?.parameters))
      : undefined;
  if (device)
    return {
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      category: 'device',
      reason: '',
      changes: [],
      more: 0,
      ...(mode ? { mode } : {}),
      ...device,
      ...(view.truncated ? { unavailable: true } : {})
    };
  if (currentCapabilityId(view.identity) === 'shell.run' && typeof file?.script === 'string') {
    const cwd = typeof file.cwd === 'string' ? file.cwd : interfaceCopy('根目录');
    const hosts = Array.isArray(file.httpsHosts)
      ? file.httpsHosts.join(', ')
      : interfaceCopy('离线');
    return {
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      action: view.label,
      target: cwd,
      category: 'command',
      ...(mode ? { mode } : {}),
      reason: interfaceCopy('脚本将在当前会话的工作范围内执行，文件改动会直接保存。'),
      changes: [interfaceCopy('网络') + ' · ' + hosts],
      more: 0,
      fileContent: file.script,
      contentLabel: interfaceCopy('脚本')
    };
  }
  const memory = /^external\.(codex|claude-code)\.memory\.(read|write)$/.exec(String(payload.tool));
  if (
    memory &&
    typeof file?.scope === 'string' &&
    (memory[2] === 'read'
      ? typeof file.content === 'string'
      : typeof file.before === 'string' && typeof file.after === 'string')
  ) {
    const reading = memory[2] === 'read';
    return {
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      action: `${externalAgentNames[memory[1] as ExternalAgentProvider]} · ${interfaceCopy(reading ? '读取记忆' : '更新记忆')}`,
      target: file.scope,
      category: reading ? 'read' : 'edit',
      reason: interfaceCopy(
        reading
          ? '将所示记忆提供给当前智能体任务，内容可能发送到它使用的模型服务。仅供当前任务使用该版本。'
          : '仅保存下面这一次改动，后续获准的智能体可读取。记忆发生变化时，本次写入将被拒绝。'
      ),
      changes: [],
      more: 0,
      ...(reading
        ? { fileContent: file.content as string, contentLabel: interfaceCopy('共享记忆') }
        : { fileChange: { before: file.before as string, after: file.after as string } })
    };
  }
  const external =
    /^external\.(codex|zcode|workbuddy|deepseek-harness|hermes-agent|openclaw)\.file\.(write|edit)$/.exec(
      String(payload.tool)
    );
  if (
    external &&
    typeof file?.path === 'string' &&
    (file.before === null || typeof file.before === 'string') &&
    typeof file.after === 'string'
  ) {
    return {
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      action: `${externalAgentNames[external[1] as ExternalAgentProvider]} · ${file.before === null ? interfaceCopy('创建文件') : interfaceCopy('修改文件')}`,
      target: file.path,
      category: 'edit',
      reason: interfaceCopy(
        '仅允许下面这一次修改，范围限于当前会话任务目录。批准前内容发生变化时，本次修改将被拒绝。'
      ),
      changes: [],
      fileChange: { before: file.before, after: file.after },
      more: 0
    };
  }
  if (
    typeof payload.tool === 'string' &&
    currentCapabilityId(payload.tool) === 'workspace.files.write' &&
    typeof file?.path === 'string' &&
    typeof file.content === 'string' &&
    typeof file.expectedVersion === 'number'
  ) {
    return {
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      action: view.label,
      target: file.path,
      category: 'edit',
      ...(mode ? { mode } : {}),
      reason: reasonOf(mode),
      changes: [
        file.expectedVersion === 0 ? interfaceCopy('新建文件') : interfaceCopy('替换文件内容'),
        interfaceCopy('文件版本发生变化时，本次写入将被拒绝。')
      ],
      fileContent: file.content,
      more: 0
    };
  }
  if (payload.tool === 'report.html') {
    const report = record(view.input);
    return {
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      action: interfaceCopy('保存研究报告'),
      target: textOf(report?.title) || interfaceCopy('HTML 报告'),
      category: 'tool',
      reason: interfaceCopy(
        '批准后将在你的账号下保存一份新的 HTML 报告，并在本会话提供预览和下载链接。'
      ),
      changes: [
        report?.date ? interfaceCopy('报告日期：{{v0}}', { v0: textOf(report.date) }) : '',
        report?.scope
          ? interfaceCopy('研究范围：{{v0}}', { v0: clip(textOf(report.scope), 160) })
          : '',
        report?.summary
          ? interfaceCopy('摘要：{{v0}}', { v0: clip(textOf(report.summary), 200) })
          : ''
      ].filter(Boolean),
      more: 0
    };
  }
  const automation = automationApproval(payload.tool, view.input, item, items);
  if (automation) {
    const { inheritMode, ...description } = automation;
    return {
      ...description,
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      ...(inheritMode && mode ? { mode } : {})
    };
  }
  const document = officeApproval(item, items, view);
  const target = document?.target ?? view.subject;
  const documentId = !document && (file?.documentId ?? file?.document_id);
  const fields = document
    ? []
    : toolFields(view.input).filter(({ value }) => !target || value !== target);
  const changes =
    document?.changes ??
    fields.map(({ label, value }) => (label ? label + '：' + clip(value, 120) : clip(value, 120)));
  return {
    itemId: item.itemId,
    runId: payload.runId,
    callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
    requestDigest: approval.requestDigest,
    action: view.label,
    ...(!document && view.provider
      ? {
          provider: view.provider,
          fields: fields.slice(0, MAX_CHANGES).map(({ label, value }) => ({
            label: label || interfaceCopy('操作参数'),
            value: clip(value, 120)
          }))
        }
      : {}),
    ...(target ? { target } : {}),
    ...(typeof documentId === 'string' && documentId && documentId !== target
      ? { reviewIdentifiers: [{ label: interfaceCopy('文档'), value: documentId }] }
      : {}),
    category: document ? 'edit' : view.category,
    ...(mode ? { mode } : {}),
    reason: reasonOf(mode, document?.effect),
    changes: changes.slice(0, MAX_CHANGES),
    more: Math.max(0, changes.length - MAX_CHANGES),
    ...(changes.length > MAX_CHANGES || changes.some((line) => line.includes('…'))
      ? {
          fileContent: document
            ? JSON.stringify(view.inputPresentation, null, 2)
            : fields.map(({ label, value }) => (label ? label + '：' + value : value)).join('\n'),
          contentLabel: interfaceCopy('操作参数')
        }
      : {})
  };
}

export function pendingApprovals(items: readonly SessionItemView[]): ApprovalRequest[] {
  return items.flatMap((item) => {
    if (item.kind !== 'call') return [];
    const request = describeApproval(item, items);
    return request ? [request] : [];
  });
}

/** Only recorded decisions qualify; execution success and automatic policy grants do not. */
export function approvalResultStatus(
  payload: unknown
): 'approved' | 'rejected' | 'cancelled' | null {
  const approval = record(record(payload)?.approval);
  if (!approval || String(approval.decidedBy ?? '').startsWith('policy:')) return null;
  return ['approved', 'rejected', 'cancelled'].includes(String(approval.status))
    ? (approval.status as 'approved' | 'rejected' | 'cancelled')
    : null;
}

export function describeApprovalResult(item: SessionItemView, items: readonly SessionItemView[]) {
  const status = approvalResultStatus(item.payload);
  if (item.kind !== 'call' || !status) return null;
  const request = describeApprovalDetails(item, items, false);
  if (!request) return null;
  const decidedAt = record(record(item.payload)?.approval)?.decidedAt;
  const call = status === 'approved' && request.category === 'device' && presentCall(item.payload);
  const outcome = call
    ? deviceOutcome(record(item.payload)?.tool, call.output, record(call.input)?.ref)
    : undefined;
  return {
    ...(typeof decidedAt === 'string' && Number.isFinite(Date.parse(decidedAt))
      ? { decidedAt }
      : {}),
    status,
    title: [request.action, request.target].filter(Boolean).join(' · '),
    result:
      outcome ??
      interfaceCopy({ approved: '已允许', rejected: '已拒绝', cancelled: '已取消' }[status])
  };
}
