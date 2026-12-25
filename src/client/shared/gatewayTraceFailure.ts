import { interfaceCopy } from './interfaceCopy';
import { modelFailureSummary } from './modelFailure';

/**
 * Gateway trace error reasons are closed server codes (model-gateway tracing,
 * billing, speech and route attempts). The trace UI only shows Chinese labels;
 * unknown codes and raw English backend messages never reach the screen.
 */
const reasonLabels: Record<string, string> = {
  provider_unavailable: '模型供应商暂时不可用',
  quota_exceeded: '可用配额不足',
  rate_limited: '请求频率过高',
  no_authorized_route: '没有可用的授权路由',
  invalid_request: '请求参数校验失败',
  unauthenticated: '身份认证失败',
  forbidden: '请求未获授权',
  timeout: '请求处理超时',
  upstream_timeout: '上游响应超时',
  provider_error: '模型供应商返回错误',
  provider_cancelled: '模型调用已取消',
  provider_redirect: '模型服务发生重定向',
  provider_request_too_large: '请求超出模型服务接收限额',
  provider_response_too_large: '模型服务响应过大',
  provider_adapter_busy: '模型适配器正忙',
  provider_adapter_unavailable: '模型适配器暂不可用',
  provider_unsupported_protocol: '模型服务不支持该协议',
  provider_native_required: '需要原生协议调用',
  provider_output_limit_exceeded: '输出长度超过模型上限',
  provider_output_capacity_unknown: '无法确认模型输出容量',
  provider_invalid_tool_history: '工具调用历史无效',
  model_error: '模型调用失败',
  model_output_failed: '模型输出失败',
  model_input_count_failed: '输入 Token 计数失败',
  model_route_unavailable: '没有可用的模型路由',
  model_revision_drift: '模型路由策略已变化',
  model_not_authorized: '当前模型未获授权',
  model_unavailable: '当前模型不可用',
  context_capacity_exceeded: '超出上下文容量',
  model_call_budget_invalid: '模型调用预算配置无效',
  model_call_budget_unverifiable: '无法校验模型调用预算',
  model_call_input_budget_exceeded: '输入超出模型调用预算',
  model_call_budget_changed: '模型调用预算已变化',
  model_call_budget_protocol_unsupported: '当前协议不支持模型调用预算',
  monthly_quota_exceeded: '月度配额已用完',
  failed: '请求处理失败',
  usage_unavailable: '用量统计暂不可用',
  audio_cost_unavailable: '音频费用暂不可用',
  admission_refused: '模型准入被拒绝',
  billing_unavailable: '计费服务暂不可用',
  asr_unavailable: '语音识别服务暂不可用',
  asr_invalid: '语音识别输入无效',
  asr_not_configured: '语音识别未配置',
  asr_upstream_unavailable: '语音识别上游不可用',
  app_host_speech_billing_unavailable: '语音计费服务暂不可用',
  app_host_speech_voice_invalid: '语音音色无效',
  app_host_speech_route_changed: '语音模型路由已变化',
  app_host_speech_upstream_invalid: '语音上游返回无效结果',
  app_host_speech_upstream_unreachable: '语音上游不可达',
  app_host_speech_upstream_interrupted: '语音上游中断',
  app_host_speech_upstream_rejected: '语音上游拒绝了请求',
  app_host_speech_budget_exhausted: '语音调用次数已用完',
  app_host_video_budget_exhausted: '视频生成次数已用完',
  app_host_capability_unavailable: '插件能力暂不可用',
  app_host_delivery_invalid: '插件投递无效',
  // Route attempts and trace statuses share the same display vocabulary.
  selected: '已选中',
  forwarded: '已转发',
  succeeded: '成功',
  truncated: '输出被截断',
  refused: '请求被拒绝',
  cancelled: '已取消',
  canceled: '已取消',
  rejected: '未选中',
  skipped: '未转发',
  not_forwarded: '未转发',
  started: '处理中'
};

const fallbackReason = '请求处理失败';

export function gatewayTraceReasonLabel(reason?: string | null): string {
  const trimmed = reason?.trim() ?? '';
  if (!trimmed) return interfaceCopy(fallbackReason);
  const key = trimmed.toLowerCase();
  const label = reasonLabels[key];
  if (label) return interfaceCopy(label);
  if (key.startsWith('app_host_speech_upstream_rejected_'))
    return interfaceCopy('语音上游拒绝了请求');
  if (key.startsWith('billing_')) return interfaceCopy('计费服务暂不可用');
  if (key.startsWith('quota_')) return interfaceCopy('配额配置暂不可用');
  if (key.startsWith('invalid_billing') || key.startsWith('invalid_quota'))
    return interfaceCopy('计费或配额参数无效');
  const provider = modelFailureSummary(key);
  if (provider) return provider;
  return interfaceCopy(fallbackReason);
}

/** Keep a recorded failure message only when it is already Chinese copy. */
export function gatewayTraceMessage(message?: string | null): string | undefined {
  const trimmed = message?.trim();
  if (!trimmed || !/[\u4e00-\u9fff]/.test(trimmed)) return undefined;
  return trimmed;
}
