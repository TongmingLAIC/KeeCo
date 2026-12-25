import { approvalFieldLabels } from '@keeco/shared/pluginUI/permissionControl';
import {
  approvalModeLabels,
  approvalPresentations,
  recordedApproval
} from '../plugins/approvalAdapters';
export { approvalModeLabels };
import { recordedTools } from '../plugins/recordedTools';
import { textOf, clip } from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ToolApprovalMode } from '@keeco/contracts';
/** Pending tool approvals described in the user's terms: what changes, where, and why it asks. */
import type { SessionItemView } from '../session/types';
import {
  decodeCallValue,
  hasPendingApproval,
  presentCall,
  record
} from '../session/callPresentation';

export type ApprovalMode = ToolApprovalMode;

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
  const described = approvalPresentations.some((entry) => entry.explanation?.(request, approval));
  if (!described && typeof approval?.explanation === 'string' && approval.explanation.trim())
    reason = approval.explanation;
  else if (approval?.reason === 'mandatory-confirmation')
    reason = interfaceCopy('此操作需要逐次确认。') + reason;
  else if (approval?.reason === 'delegation-required')
    reason = interfaceCopy('当前授权未覆盖此次访问。请核对执行者和授权范围。') + reason;
  else if (!described && approval?.reason === 'operation-confirmation' && !reason) {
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
  requirePending = true,
  presented?: ReturnType<typeof presentCall>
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
  const view = presented ?? presentCall(item.payload);
  const file = record(view.input);
  const mode =
    typeof approval.mode === 'string' && approvalModeLabels && approval.mode in approvalModeLabels
      ? (approval.mode as ApprovalMode)
      : undefined;
  const custom = recordedApproval({
    tool: payload.tool,
    view,
    item,
    items,
    reason: reasonOf(mode)
  });
  if (custom) {
    const { inheritMode, ...description } = custom;
    return {
      ...description,
      itemId: item.itemId,
      runId: payload.runId,
      callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
      requestDigest: approval.requestDigest,
      ...(inheritMode && mode ? { mode } : {})
    };
  }
  const review = recordedTools.owner(payload.tool)?.approval?.(item, items, view);
  const target = review?.target ?? view.subject;
  const documentId = !review && (file?.documentId ?? file?.document_id);
  const fields = review
    ? []
    : toolFields(view.input).filter(({ value }) => !target || value !== target);
  const changes =
    review?.changes ??
    fields.map(({ label, value }) => (label ? label + '：' + clip(value, 120) : clip(value, 120)));
  return {
    itemId: item.itemId,
    runId: payload.runId,
    callId: typeof approval.callId === 'string' ? approval.callId : payload.callId,
    requestDigest: approval.requestDigest,
    action: view.label,
    ...(!review && view.provider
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
    category: review?.category ?? view.category,
    ...(mode ? { mode } : {}),
    reason: reasonOf(mode, review?.effect),
    changes: changes.slice(0, MAX_CHANGES),
    more: Math.max(0, changes.length - MAX_CHANGES),
    ...(changes.length > MAX_CHANGES || changes.some((line) => line.includes('…'))
      ? {
          fileContent: review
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
  const call = presentCall(item.payload);
  const request = describeApprovalDetails(item, items, false, call);
  if (!request) return null;
  const decidedAt = record(record(item.payload)?.approval)?.decidedAt;
  let outcome: string | undefined;
  if (status === 'approved') {
    const tool = record(item.payload)?.tool;
    for (const presenter of approvalPresentations) {
      outcome = presenter.outcome?.(tool, call.output, record(call.input)?.ref);
      if (outcome !== undefined) break;
    }
  }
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
