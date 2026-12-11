import { officeCallFailure } from '@keeco/plugins/documents/client/callFailure';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
type FailurePayload = { failure?: { message?: string; code?: string } | null };

export function sessionCapabilityRefusalText(reason: unknown): string | undefined {
  if (typeof reason !== 'string') return undefined;
  switch (reason.replace(/^delivery_attempt_\d+:/, '')) {
    case 'plugin_operation_revoked':
      return interfaceCopy(
        '所选插件或操作已不可用。请在输入框的 / 菜单打开「插件」，检查会话组合后重新发送。'
      );
    case 'skill_selection_ambiguous':
      return interfaceCopy('有多个同名技能。请在输入框输入 $，选择要使用的技能后发送。');
    case 'skill_selection_unavailable':
    case 'skill_selection_unauthorized':
    case 'skill_revoked':
    case 'skill_bytes_missing':
      return interfaceCopy('所选技能当前不可用。请从技能目录重新选择后发送。');
    case 'skill_plugin_unavailable':
    case '所需插件未启用，无法使用该技能。':
      return interfaceCopy('该技能需要的插件未启用。请在插件目录启用后重新发送。');
    case 'unknown_capability':
      return interfaceCopy('所选工具或操作当前不可用，请检查是否已启用');
    case 'missing_service':
      return interfaceCopy('服务暂时不可用，请稍后重试');
    default:
      return undefined;
  }
}

function toolErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string')
    return error.message;
  return '';
}

const applicationAuthorizationErrors = new Set([
  'application_call_declaration_required',
  'application_dependency_declaration_required',
  'application_execution_subject_unavailable'
]);

export function isApplicationAuthorizationFailure(error: unknown, failureCode?: string): boolean {
  const messageCode = toolErrorMessage(error)
    .replace(/^Error: /, '')
    .split(':', 1)[0]
    ?.trim();
  return (
    applicationAuthorizationErrors.has(failureCode?.toLowerCase() ?? '') ||
    applicationAuthorizationErrors.has(messageCode?.toLowerCase() ?? '')
  );
}

/** Only known diagnostic codes become product copy; arbitrary provider errors may contain secrets. */
export function toolFailureText(error: unknown, failureCode?: string): string | undefined {
  const raw = toolErrorMessage(error);
  // The legacy Session Office bridge appended argument guidance to every review error.
  const message = raw.replace(/\. Supply correct parameters before retrying\.$/, '');
  const officeFailure = officeCallFailure(message, failureCode);
  if (officeFailure) return officeFailure;
  if (message === 'Error: Native tool owner closed' || message === 'Native tool owner closed')
    return interfaceCopy('工具服务已关闭，本次操作结果未确认。');
  // Native schema refinements can arrive as a serialized Zod issue list.
  if (message.startsWith('[')) {
    try {
      const issues: unknown = JSON.parse(message);
      if (
        Array.isArray(issues) &&
        issues.length > 0 &&
        issues.every(
          (issue) =>
            issue?.code === 'custom' &&
            Array.isArray(issue.path) &&
            typeof issue.message === 'string'
        )
      )
        return interfaceCopy('工具调用参数不符合要求，未能完成此操作。');
    } catch {
      // Other diagnostics still use the known codes below.
    }
  }
  const browserFailure = browserFailureText(message, failureCode);
  if (browserFailure) return browserFailure;
  if (isApplicationAuthorizationFailure(message, failureCode))
    return interfaceCopy('内部执行授权校验未通过，此操作尚未执行。');
  const code = message
    .replace(/^Error: /, '')
    .split(':', 1)[0]
    ?.trim();
  switch (code) {
    case 'tool_result_not_found':
      return interfaceCopy('未找到工具执行结果。');
    case 'tool_result_ambiguous':
      return interfaceCopy('有多条工具执行记录匹配。');
    case 'data_source_changed':
      return interfaceCopy('读取资料时发现版本不一致。请在当前会话继续，以重新核对来源。');
    case 'native_history_context_timed_out':
      return interfaceCopy('读取会话历史超时。');
    case 'office_catalog_history_source_changed':
      return interfaceCopy(
        '会话引用的主题或模板版本未通过校验。可在新会话中打开已保存的文档继续。'
      );
    case 'office_history_source_unavailable':
    case 'office_history_evidence_unverifiable':
    case 'office_preference_history_ledger_unavailable':
      return interfaceCopy('历史文档操作记录未通过校验。已保存的文档仍保留。');
    case 'project_session_required':
      return interfaceCopy('这项操作需要访问项目资源。请将会话关联到对应的项目后重试。');
    case 'memory_history_envelope_unsupported':
      return interfaceCopy('读取历史工具记录时中断。');
    case 'project_file_tools_unavailable':
    case 'data_project_files_unavailable':
      return interfaceCopy('项目文件服务当前不可用，此操作尚未执行。');
    case 'capability_permission_denied':
      return interfaceCopy('此操作未通过权限检查。请核对资源访问权限和会话审批设置。');
    case '此文档或来源文件权限已关闭。':
      return interfaceCopy(
        '文档或来源文件的授权校验未通过。请先查看文档当前状态，避免重复创建或重复写入。'
      );
    case 'invalid arguments':
    case 'INVALID_ARGS':
    case 'invalid_request':
      return interfaceCopy('工具调用参数不符合要求，未能完成此操作。');
    default:
      return undefined;
  }
}

function browserFailureText(message: string, failureCode?: string): string | undefined {
  let code = failureCode ?? message.split(':', 1)[0]?.trim();
  // Previous browser receipts already carried a structured recovery object.
  const json = message.replace(/^Error: /, '');
  if (json.startsWith('{')) {
    try {
      const refusal = JSON.parse(json) as { code?: string; message?: string; recovery?: string };
      if (refusal.code === 'resource_busy') {
        if (
          refusal.recovery === 'restore_browser_connection' ||
          refusal.message === 'no active lease on the resource'
        )
          code = 'browser_lease_unavailable';
        if (
          refusal.recovery === 'wait_for_browser_handback' ||
          refusal.message ===
            'a human controller holds this resource; agent input resumes after handback' ||
          refusal.message === 'a human controller holds this resource; close resumes after handback'
        )
          code = 'browser_control_held';
      }
    } catch {
      // Unrecognized tool output is never displayed as a public error message.
    }
  }
  switch (code) {
    case 'browser_resource_required':
      return interfaceCopy('当前会话还未连接浏览器标签页。请连接要使用的标签页后继续。');
    case 'browser_lease_unavailable':
      return interfaceCopy('当前标签页的连接已失效。请重新连接该标签页后继续。');
    case 'browser_control_held':
      return interfaceCopy('浏览器正在由人工控制。请在浏览器面板选择「交还给智能体」后继续。');
    default:
      return undefined;
  }
}

// Native runs settle with the provider's message only, so codes alone miss them.
const PROVIDER_FAILURES: readonly {
  code: string;
  message: RegExp;
  label?: string;
  text: string;
}[] = [
  {
    code: 'model_dlp_input_denied',
    message: /^(?:model_dlp_input_denied|Model content policy denied the input)$/,
    get text() {
      return interfaceCopy('本次输入未通过所用模型资源的内容检查，尚未发送给模型。');
    }
  },
  {
    code: 'model_dlp_output_denied',
    message: /^(?:model_dlp_output_denied|Model content policy denied the output)$/,
    get text() {
      return interfaceCopy('模型响应未通过内容检查，未展示或作为后续工具输入。');
    }
  },
  {
    code: 'model_dlp_transport_unsupported',
    message:
      /^(?:model_dlp_transport_unsupported|Model content policy requires inspectable text input and output)$/,
    get text() {
      return interfaceCopy(
        '所用模型资源启用了内容检查，当前音频或媒体通道尚不能完成该检查，已拒绝本次调用。'
      );
    }
  },
  {
    code: 'model_dlp_policy_unavailable',
    message: /^(?:model_dlp_policy_unavailable|Model content policy unavailable)$/,
    get text() {
      return interfaceCopy('无法读取所用模型资源的内容规则，已暂停本次调用。请稍后重试。');
    }
  },
  {
    code: 'provider_authentication_failed',
    label: '模型服务认证失败',
    message:
      /^(?:provider_authentication_failed|model provider HTTP 401|模型认证失败，请检查模型连接凭据。)$/i,
    get text() {
      return interfaceCopy(
        '模型服务认证失败，未能生成回复。请检查该模型服务的 API Key；如果使用企业提供的模型，请联系管理员更新凭据。也可以在输入框选择其他可用模型后重新发送。'
      );
    }
  },
  {
    code: 'provider_permission_denied',
    label: '当前账号无权调用此模型',
    message: /^(?:provider_permission_denied|model provider HTTP 403|当前账号无权调用此模型。)$/i,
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
    message: /^(?:provider_rate_limited$|model provider HTTP 429$|quota exceeded for )/i,
    get text() {
      return interfaceCopy(
        '模型服务限制了本次请求。请稍后重新发送，或选择其他可用模型；若持续发生，请检查该服务的额度与调用限制。'
      );
    }
  },
  {
    code: 'provider_service_unavailable',
    label: '模型服务暂时不可用',
    message: /^(?:provider_service_unavailable|model provider HTTP 5\d\d)$/i,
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
    message: /^model provider HTTP 400 \(1210\)$/,
    get text() {
      return interfaceCopy('模型服务拒绝了本次请求参数（HTTP 400，服务代码 1210）。可以重新发送。');
    }
  },
  {
    code: 'provider_bad_request',
    label: '模型服务拒绝了请求（HTTP 400）',
    message: /^model provider HTTP 400$/,
    get text() {
      return interfaceCopy(
        '模型服务拒绝了本次请求（HTTP 400）。这次记录没有包含服务端的具体原因。'
      );
    }
  },
  {
    code: 'provider_unreachable',
    label: '无法连接模型服务',
    message: /^(?:provider_unreachable|Model provider request failed)$/i,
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
    message: /^model provider HTTP 408$|model provider timed out after \d+ms/i,
    get text() {
      return interfaceCopy('模型响应超时，请重新发送。');
    }
  },
  {
    code: 'provider_empty_completion',
    label: '模型没有返回内容',
    message: /model provider finished without an answer or tool call/,
    get text() {
      return interfaceCopy('模型没有返回回复或工具调用。请重新发送，或换一个模型。');
    }
  },
  {
    code: 'provider_invalid_response',
    label: '模型服务响应格式异常',
    message: /model provider response carried no message/,
    get text() {
      return interfaceCopy(
        '模型返回的内容无法解析为有效回复或工具调用。请重新发送，或换一个模型。'
      );
    }
  },
  {
    code: 'provider_stream_interrupted',
    label: '模型输出中断',
    message: /model provider stream ended before the completion finished/,
    get text() {
      return interfaceCopy('模型的输出在完成前中断。请重新发送。');
    }
  },
  {
    code: 'provider_truncated',
    message: /model provider truncated the completion/,
    get text() {
      return interfaceCopy('模型输出达到长度上限，回复不完整。');
    }
  },
  {
    code: 'provider_refused',
    label: '模型拒绝了这次请求。',
    message: /model provider refused the completion/,
    get text() {
      return interfaceCopy('模型拒绝了这次请求。');
    }
  },
  {
    code: 'provider_http_error',
    label: '模型服务拒绝了请求',
    message: /^(?:provider_http_error|model provider HTTP \d{3})$/i,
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

export function toolRetryStopReason(payload: FailurePayload) {
  const failure = payload.failure;
  if (!failure) return undefined;
  return (['repeated_authorization_denial', 'tool_recovery_exhausted'] as const).find((reason) => {
    const diagnostic = 'decision_blocked:' + reason;
    return (
      failure.code === reason ||
      failure.code === diagnostic ||
      failure.message?.includes(diagnostic)
    );
  });
}

export function isRunRecoveryFailure(payload: FailurePayload): boolean {
  const code = payload.failure?.code;
  return code === 'unknown_side_effect' || code === 'recovery_unavailable';
}

export function knownFailureText(
  payload: FailurePayload,
  enterpriseProvided?: boolean
): string | undefined {
  if (isRunRecoveryFailure(payload)) {
    if (
      payload.failure?.code === 'unknown_side_effect' ||
      /^(?:settlement_unavailable: )?run [\w-]+ settlement blocked \(external-unknown\); awaiting durable convergence$/.test(
        payload.failure?.message ?? ''
      )
    )
      return interfaceCopy('有一项操作的结果未确认。请先核对操作结果，再决定是否重试。');
    return interfaceCopy('本次任务未能恢复。你可以在当前会话继续。');
  }
  const retryStop = toolRetryStopReason(payload);
  if (retryStop === 'repeated_authorization_denial')
    return interfaceCopy('这一步需要的授权仍不可用，已停止尝试。');
  if (retryStop === 'tool_recovery_exhausted')
    return interfaceCopy('同一操作连续失败，已停止重试。已保存的内容仍可使用。');
  const executionFailure =
    toolFailureText(payload.failure?.message) ?? toolFailureText(payload.failure?.code);
  if (executionFailure) return executionFailure;
  const known = providerFailure(payload);
  if (known?.code === 'provider_authentication_failed' && enterpriseProvided !== undefined)
    return enterpriseProvided
      ? interfaceCopy(
          '企业提供的模型认证失败，未能生成回复。请联系管理员检查模型服务凭据，或在输入框选择其他可用模型后重新发送。'
        )
      : interfaceCopy(
          '模型服务认证失败，未能生成回复。请检查该模型服务的 API Key，或在输入框选择其他可用模型后重新发送。'
        );
  return known?.text;
}
