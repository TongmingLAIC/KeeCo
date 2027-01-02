import { interfaceCopy } from './interfaceCopy';

export type FailurePayload = { failure?: { message?: string; code?: string } | null };

// Native runs settle with the provider's message only, so codes alone miss them.
const PROVIDER_FAILURES: readonly {
  code: string;
  message: RegExp;
  label?: string;
  text: string;
}[] = [
  {
    code: 'model_dlp_input_denied',
    message:
      /^(?:model_dlp_input_denied|Model content policy denied the input|模型内容策略拒绝了本次输入。)$/,
    get text() {
      return interfaceCopy('本次输入未通过所用模型资源的内容检查，尚未发送给模型。');
    }
  },
  {
    code: 'model_dlp_output_denied',
    message:
      /^(?:model_dlp_output_denied|Model content policy denied the output|模型内容策略拒绝了本次输出。)$/,
    get text() {
      return interfaceCopy('模型响应未通过内容检查，未展示或作为后续工具输入。');
    }
  },
  {
    code: 'model_dlp_transport_unsupported',
    message:
      /^(?:model_dlp_transport_unsupported|Model content policy requires inspectable text input and output|模型内容策略要求输入和输出为可检查的文本。)$/,
    get text() {
      return interfaceCopy(
        '所用模型资源启用了内容检查，当前音频或媒体通道尚不能完成该检查，已拒绝本次调用。'
      );
    }
  },
  {
    code: 'model_dlp_policy_unavailable',
    message:
      /^(?:model_dlp_policy_unavailable|Model content policy unavailable|模型内容策略暂不可用。)$/,
    get text() {
      return interfaceCopy('无法读取所用模型资源的内容规则，已暂停本次调用。请稍后重试。');
    }
  },
  {
    code: 'provider_authentication_failed',
    label: '模型服务认证失败',
    message:
      /^(?:provider_authentication_failed|model provider HTTP 401|模型提供方 HTTP 401|模型认证失败，请检查模型连接凭据。)$/i,
    get text() {
      return interfaceCopy(
        '模型服务认证失败，未能生成回复。请检查该模型服务的 API Key；如果使用企业提供的模型，请联系管理员更新凭据。也可以在输入框选择其他可用模型后重新发送。'
      );
    }
  },
  {
    code: 'provider_permission_denied',
    label: '当前账号无权调用此模型',
    message:
      /^(?:provider_permission_denied|model provider HTTP 403|模型提供方 HTTP 403|当前账号无权调用此模型。)$/i,
    get text() {
      return interfaceCopy(
        '模型服务拒绝了访问。请检查该服务账号是否有权使用所选模型；企业提供的模型请联系管理员处理，或选择其他可用模型后重新发送。'
      );
    }
  },
  {
    code: 'provider_quota_exceeded',
    message:
      /^(?:(?:provider_quota_exceeded|insufficient_quota|billing_hard_limit_reached|QUOTA|ACCOUNT_QUOTA|monthly_quota_exceeded|connected_model_inference_budget_exhausted|模型服务额度不足。)$|quota exceeded for provider:[^;]+:(?:spend|cost);)/i,
    label: '模型服务额度不足',
    get text() {
      return interfaceCopy('模型服务额度不足');
    }
  },
  {
    code: 'provider_rate_limited',
    label: '模型服务限流',
    message:
      /^(?:(?:provider_rate_limited|model provider HTTP 429|模型提供方 HTTP 429)$|quota exceeded for )/i,
    get text() {
      return interfaceCopy(
        '模型服务限制了本次请求。请稍后重新发送，或选择其他可用模型；若持续发生，请检查该服务的额度与调用限制。'
      );
    }
  },
  {
    code: 'provider_service_unavailable',
    label: '模型服务暂时不可用',
    message: /^(?:provider_service_unavailable|model provider HTTP 5\d\d|模型提供方 HTTP 5\d\d)$/i,
    get text() {
      return interfaceCopy(
        '模型服务返回了服务端错误。请稍后重新发送，或在输入框选择其他可用模型。'
      );
    }
  },
  {
    code: 'connected_model_unavailable',
    message: /^(?:Error: )?connected_model_unavailable$/,
    get text() {
      return interfaceCopy('所选企业模型当前不可用。请查看企业资源与授权，或选择其他模型。');
    }
  },
  {
    code: 'bigmodel_parameter_refusal',
    label: '模型请求参数有误（HTTP 400，服务代码 1210）',
    message: /^(?:model provider|模型提供方) HTTP 400 \(1210\)$/,
    get text() {
      return interfaceCopy('模型服务拒绝了本次请求参数（HTTP 400，服务代码 1210）。可以重新发送。');
    }
  },
  {
    code: 'provider_bad_request',
    label: '模型服务拒绝了请求（HTTP 400）',
    message: /^(?:model provider|模型提供方) HTTP 400$/,
    get text() {
      return interfaceCopy(
        '模型服务拒绝了本次请求（HTTP 400）。这次记录没有包含服务端的具体原因。'
      );
    }
  },
  {
    code: 'provider_unreachable',
    label: '无法连接模型服务',
    message:
      /^(?:provider_unreachable|Model provider request failed|模型提供方请求失败|模型供应商请求失败。)$/i,
    get text() {
      return interfaceCopy(
        '无法连接模型服务。请检查网络与服务地址后重新发送，或选择其他可用模型。'
      );
    }
  },
  {
    code: 'provider_subscription_invalid',
    label: '模型服务订阅不可用',
    message:
      /^(?:provider_subscription_invalid$|模型供应商拒绝调用：Coding Plan 订阅无效或已过期。)/,
    get text() {
      return interfaceCopy(
        '模型服务的订阅或额度不可用。请由该模型配置负责人检查订阅状态，或选择其他可用模型后重新发送。'
      );
    }
  },
  {
    code: 'provider_context_exceeded',
    label: '请求超出模型的上下文容量',
    message: /^(?:provider_context_exceeded$|会话内容超过了模型的上下文容量。)/,
    get text() {
      return interfaceCopy(
        '本次请求超出了模型的上下文容量。请减少附件或内容，或选择支持更长上下文的模型。'
      );
    }
  },
  {
    code: 'device_access_revoked',
    message: /device_access_revoked/,
    get text() {
      return interfaceCopy(
        '此设备的企业授权已撤销。已有聊天保留，请重新连接账号或选择其他模型后发送。'
      );
    }
  },
  {
    code: 'connected_model_not_authorized',
    message: /connected_model_not_authorized/,
    get text() {
      return interfaceCopy('此企业模型已停止授权，请检查企业连接或选择其他模型。');
    }
  },
  {
    code: 'connected_model_invalid_response',
    label: '模型服务响应格式异常',
    message: /^connected_model_invalid_response$/,
    get text() {
      return interfaceCopy(
        '模型连接返回了无法识别的响应。请检查连接服务是否正常，或选择其他可用模型后重新发送。'
      );
    }
  },
  {
    code: 'connected_model_request_too_large',
    label: '请求超出模型服务的接收限额',
    message: /connected_model_request_too_large/,
    get text() {
      return interfaceCopy(
        '会话内容超出了企业服务单次请求的接收上限。请使用 /compact 整理上下文，或减少附件与工具后重新发送。'
      );
    }
  },
  {
    code: 'connected_model_media_unsupported',
    label: '当前模型连接不支持媒体附件',
    message: /connected_model_media_unsupported/,
    get text() {
      return interfaceCopy('此企业连接暂不支持媒体附件，请使用文字或选择支持附件的模型。');
    }
  },
  {
    code: 'provider_timeout',
    label: '模型服务响应超时',
    message:
      /^model provider HTTP 408$|model provider timed out after \d+ms|模型提供方在 \d+ms 后超时/i,
    get text() {
      return interfaceCopy('模型响应超时，请重新发送。');
    }
  },
  {
    code: 'provider_empty_completion',
    label: '模型没有返回内容',
    message:
      /(?:model provider finished without an answer or tool call|模型提供方未返回回复或工具调用)/,
    get text() {
      return interfaceCopy('模型没有返回回复或工具调用。请重新发送，或换一个模型。');
    }
  },
  {
    code: 'provider_invalid_response',
    label: '模型服务响应格式异常',
    message: /(?:model provider response carried no message|模型提供方响应不含消息)/,
    get text() {
      return interfaceCopy(
        '模型返回的内容无法解析为有效回复或工具调用。请重新发送，或换一个模型。'
      );
    }
  },
  {
    code: 'provider_stream_interrupted',
    label: '模型输出中断',
    message: /(?:model provider stream ended before the completion finished|模型流在完成前结束)/,
    get text() {
      return interfaceCopy('模型的输出在完成前中断。请重新发送。');
    }
  },
  {
    code: 'provider_truncated',
    message: /(?:model provider truncated the completion|模型提供方截断了回复)/,
    get text() {
      return interfaceCopy('模型输出达到长度上限，回复不完整。');
    }
  },
  {
    code: 'provider_refused',
    label: '模型拒绝了这次请求。',
    message: /(?:model provider refused the completion|模型提供方拒绝了该回复)/,
    get text() {
      return interfaceCopy('模型拒绝了这次请求。');
    }
  },
  {
    code: 'run_model_calls_exhausted',
    label: '本次任务的模型调用次数已用完',
    message: /^(?:run|auxiliary)_model_calls_exhausted$/,
    get text() {
      return interfaceCopy(
        '本次任务的模型调用次数已用完，已完成的步骤保留。发送“继续”可以接着处理。'
      );
    }
  },
  {
    code: 'run_token_budget_exhausted',
    label: '本次任务已达到用量上限',
    message: /^run_(?:token|spend)_budget_exhausted$/,
    get text() {
      return interfaceCopy('本次任务已达到设定的用量上限，已完成的步骤保留。');
    }
  },
  {
    code: 'provider_http_error',
    label: '模型服务拒绝了请求',
    message: /^(?:provider_http_error|model provider HTTP \d{3}|模型提供方 HTTP \d{3})$/i,
    get text() {
      return interfaceCopy(
        '模型服务未接受本次请求，当前记录没有更具体的原因。请换一个可用模型，或请模型配置负责人检查服务端调用日志。'
      );
    }
  }
];

export function providerFailure(payload: FailurePayload) {
  const code = payload.failure?.code;
  const message = payload.failure?.message ?? '';
  if (
    code === 'provider_quota_exceeded' &&
    /^智谱(?:查询模型参数|调用模型)失败（1113）。/.test(message)
  )
    return {
      code,
      label: undefined,
      text: interfaceCopy(
        '智谱返回 1113。请核对这把 API Key 的计费方式和账户余额。Coding Plan 仅适用于智谱指定的工具。'
      )
    };
  if (code && code !== 'provider_http_error') {
    const typed = PROVIDER_FAILURES.find((failure) => failure.code === code);
    if (typed) return typed;
  }
  return PROVIDER_FAILURES.find(
    (failure) =>
      failure.code === code ||
      failure.message.test(message) ||
      // Older native settlements incorrectly stored the error message as code.
      failure.message.test(code ?? '') ||
      message === failure.code
  );
}

export function modelFailureText(payload: FailurePayload): string | undefined {
  const failure = providerFailure(payload);
  if (failure) return failure.label ? interfaceCopy(failure.label) : failure.text;
  if (payload.failure?.code === 'model_not_authorized')
    return interfaceCopy('所选模型不可用，请检查授权或选择其他模型。');
  if (payload.failure?.code === 'model_unavailable') return interfaceCopy('当前模型不可用');
}

export function modelFailureSummary(code: string) {
  return code === 'connected_model_unavailable'
    ? interfaceCopy('模型服务暂时不可用')
    : modelFailureText({ failure: { code } });
}
