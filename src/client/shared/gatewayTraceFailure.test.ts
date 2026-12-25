import { describe, expect, it } from 'vitest';
import { gatewayTraceMessage, gatewayTraceReasonLabel } from './gatewayTraceFailure';

describe('gatewayTraceReasonLabel', () => {
  it('names gateway, provider, billing and speech failure codes in Chinese', () => {
    expect(gatewayTraceReasonLabel('provider_unavailable')).toBe('模型供应商暂时不可用');
    expect(gatewayTraceReasonLabel('provider_error')).toBe('模型供应商返回错误');
    expect(gatewayTraceReasonLabel('upstream_timeout')).toBe('上游响应超时');
    expect(gatewayTraceReasonLabel('model_error')).toBe('模型调用失败');
    expect(gatewayTraceReasonLabel('context_capacity_exceeded')).toBe('超出上下文容量');
    expect(gatewayTraceReasonLabel('provider_authentication_failed')).toBe('模型服务认证失败');
    expect(gatewayTraceReasonLabel('monthly_quota_exceeded')).toBe('月度配额已用完');
    expect(gatewayTraceReasonLabel('billing_policy_unavailable')).toBe('计费服务暂不可用');
    expect(gatewayTraceReasonLabel('quota_policy_unavailable')).toBe('配额配置暂不可用');
    expect(gatewayTraceReasonLabel('app_host_speech_upstream_rejected_429')).toBe(
      '语音上游拒绝了请求'
    );
    expect(gatewayTraceReasonLabel('asr_unavailable')).toBe('语音识别服务暂不可用');
    expect(gatewayTraceReasonLabel('selected')).toBe('已选中');
  });

  it('never leaks unknown codes', () => {
    expect(gatewayTraceReasonLabel('some_future_code')).toBe('请求处理失败');
    expect(gatewayTraceReasonLabel('')).toBe('请求处理失败');
    expect(gatewayTraceReasonLabel(undefined)).toBe('请求处理失败');
  });
});

describe('gatewayTraceMessage', () => {
  it('keeps Chinese messages and drops raw English backend errors', () => {
    expect(gatewayTraceMessage('上游模型在超时时间内未响应')).toBe('上游模型在超时时间内未响应');
    expect(gatewayTraceMessage('model provider was unavailable')).toBeUndefined();
    expect(gatewayTraceMessage('  ')).toBeUndefined();
  });
});
