import { deviceFailureFallback } from '@keeco/shared/pluginUI/deviceFailures';
import { handoffOutcome } from '@keeco/plugins/system-shared/recorded-device';
import {
  mobileDeviceActions,
  mobileAgentReads,
  mobileDevicePageSize,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { deviceOperationFailure } from '@keeco/shared/api/mobileDevice';
import { type Review, type Detail } from '@keeco/plugins/libraries/devices/reviews';

import type {
  ApprovalPresentation,
  CallPresentation
} from '@keeco/shared/pluginUI/callPresentation';
import { record, decodeCallValue } from '@keeco/shared/pluginUI/callValues';
import { desktopFileFailure } from '../desktop-file-copy';
import { recordedDeviceInput, deviceJobOutcome } from './recordedDevice';

export function createDeviceReviews(
  lookup: (action: string) => Review | undefined,
  retired: ReadonlyMap<string, Review>
) {
  function recordedReview(tool: unknown) {
    if (typeof tool !== 'string' || !tool.startsWith('device.')) return;
    const action = tool.slice('device.'.length);
    return lookup(action) ?? retired.get(action);
  }
  function deviceApproval(tool: unknown, input: unknown): Detail | undefined {
    if (typeof tool !== 'string' || !tool.startsWith('device.')) return;
    const action = tool.slice('device.'.length);
    if (retired.has(action)) return { action: interfaceCopy('此操作已停用'), unavailable: true };
    if (!Object.hasOwn(mobileDeviceActions, action)) return;
    const review = lookup(action);
    const detail = review?.describe?.(tool, input);
    if (!detail?.device) return detail;
    review?.adjust?.(detail.device, action as MobileDeviceAction, input);
    detail.device.operation = action as MobileDeviceAction;
    if (Object.hasOwn(mobileAgentReads, action)) {
      const name = action as keyof typeof mobileAgentReads;
      const query = mobileDeviceActions[name].parse(input);
      const totalOnly = 'countOnly' in query && query.countOnly;
      detail.device.readAccess = {
        capability: interfaceCopy(mobileAgentReads[name]),
        ...(!totalOnly && { pageSize: query.limit ?? mobileDevicePageSize })
      };
    }

    return detail;
  }
  const failures: Record<string, string> = {
    permission_denied: '系统设置未允许访问',
    outside_scope: '不在你允许读取的范围内',
    model_not_allowed: '当前模型未被允许接收手机数据',
    foreground_required: '请在手机上打开 KeeCo 后继续',
    media_unavailable_or_too_large: '照片或视频无法读取或过大，请重新选择',
    file_unavailable_or_too_large: '文件无法读取或过大，请重新选择'
  };
  function deviceOutcome(tool: unknown, output: unknown, ref?: unknown) {
    if (typeof tool !== 'string' || !tool.startsWith('device.')) return;
    const action = tool.slice('device.'.length);
    const review = recordedReview(tool);
    if (!review || !output || typeof output !== 'object') return;
    if ('isError' in output && output.isError === true) return interfaceCopy('操作失败');
    const result =
      'isError' in output && output.isError === false && 'value' in output ? output.value : output;
    if (!result || typeof result !== 'object' || !('status' in result)) return;
    const custom = review.outcome?.(tool, result, ref);
    if (custom) return custom;
    if (result.status === 'failed') {
      const code = 'code' in result ? result.code : undefined;
      const message = deviceOperationFailure(code, action);
      if (message) return message;
      if (code === 'data_unavailable' && review.unavailable)
        return interfaceCopy(review.unavailable);
      return interfaceCopy(
        deviceFailureFallback('approval', code) ??
          (typeof code === 'string' && Object.hasOwn(failures, code) ? failures[code]! : '操作失败')
      );
    }
    if (result.status === 'cancelled') return interfaceCopy(review.cancelled ?? '已取消系统操作');
    const feedback = handoffOutcome(
      action,
      result.status,
      'data' in result ? result.data : undefined
    );
    if (feedback) return feedback;
    if (result.status === 'opened' && review.opened) return interfaceCopy(review.opened);
    if (result.status === 'completed' && review.completed) return interfaceCopy(review.completed);
  }

  const approval: ApprovalPresentation = {
    describe({ tool, view }) {
      const device =
        typeof tool === 'string' && tool.startsWith('device.')
          ? deviceApproval(tool, decodeCallValue(record(view.technical)?.parameters))
          : undefined;
      if (device)
        return {
          category: 'device',
          reason: '',
          changes: [],
          more: 0,
          inheritMode: true,
          ...device,
          ...(view.truncated ? { unavailable: true } : {})
        };
    },
    allowTaskPermission: (request) => request.category !== 'device',
    outcome: deviceOutcome,
    explanation(request, approval) {
      if (!request.device || approval?.reason !== 'operation-confirmation') return false;
      if (typeof approval.explanation === 'string' && approval.explanation.trim())
        request.device.reviewNote = approval.explanation;
      return true;
    }
  };
  return { recordedReview, deviceApproval, deviceOutcome, approval };
}
export const systemCalls: CallPresentation = {
  safeInput: recordedDeviceInput,
  failure: desktopFileFailure,
  outcome({ tool, identity, external, value, ref, language }) {
    const job = deviceJobOutcome(tool, value, ref, language);
    if (job) return job;
    // Ignore queried objects and wrapped calls. Only a device tool's own receipt can override its status.
    if (
      external ||
      tool !== identity ||
      !tool.startsWith('device.') ||
      !Object.hasOwn(mobileDeviceActions, tool.slice('device.'.length))
    )
      return;
    const status = value?.status;
    return {
      status:
        status === 'failed' || status === 'cancelled'
          ? status
          : status === 'pending'
            ? 'unknown'
            : undefined,
      handedOff: status === 'opened'
    };
  }
};
