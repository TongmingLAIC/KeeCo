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
import { type Review, type Detail } from '@keeco/plugins/system-shared/reviews';
import { devicePresentations } from '../plugins/devicePresentations';

const lookup = devicePresentations<Review>(
  import.meta.glob(
    '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/review.tsx',
    { eager: true, import: 'default' }
  )
);
const historical = import.meta.glob<Readonly<Record<string, Review>>>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/legacy.tsx',
  { eager: true, import: 'default' }
);
const retired = new Map(Object.values(historical).flatMap((views) => Object.entries(views)));

export function recordedReview(tool: unknown) {
  if (typeof tool !== 'string' || !tool.startsWith('device.')) return;
  const action = tool.slice('device.'.length);
  return lookup(action) ?? retired.get(action);
}
export function deviceApproval(tool: unknown, input: unknown): Detail | undefined {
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
export function deviceOutcome(tool: unknown, output: unknown, ref?: unknown) {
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
    if (code === 'data_unavailable' && review.unavailable) return interfaceCopy(review.unavailable);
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
