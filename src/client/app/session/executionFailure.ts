import { recordedTools } from '../plugins/recordedTools';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { providerFailure, type FailurePayload } from '@keeco/shared/modelFailure';

export { modelFailureText, providerFailure } from '@keeco/shared/modelFailure';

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
  const message = toolErrorMessage(error);
  const pluginFailure = recordedTools.failure(message, failureCode);
  if (pluginFailure) return pluginFailure;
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
    case 'project_session_required':
      return interfaceCopy('这项操作需要访问项目资源。请将会话关联到对应的项目后重试。');
    case 'computer_resource_required':
      return interfaceCopy('当前会话还未连接电脑。请先打开「电脑操作」并连接桌面后继续。');
    case 'memory_history_envelope_unsupported':
      return interfaceCopy('读取历史工具记录时中断。');
    case 'project_file_tools_unavailable':
    case 'data_project_files_unavailable':
      return interfaceCopy('项目文件服务当前不可用，此操作尚未执行。');
    case 'capability_permission_denied':
      return interfaceCopy('此操作未通过权限检查。请核对资源访问权限和会话审批设置。');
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
  let localizedMessage: string | undefined;
  let structured = false;
  // Previous browser receipts already carried a structured recovery object.
  const json = message.replace(/^Error: /, '');
  if (json.startsWith('{')) {
    try {
      const refusal = JSON.parse(json) as { code?: string; message?: string; recovery?: string };
      if (typeof refusal.code === 'string') {
        code = refusal.code;
        structured = true;
      }
      if (typeof refusal.message === 'string' && /[\u4e00-\u9fff]/.test(refusal.message))
        localizedMessage = refusal.message;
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
  // Non-structured codes belong to the generic tool failure vocabulary.
  if (!structured && !browserConnectionCodes.has(code ?? '')) return undefined;
  const copy = refusalCopy(code);
  return copy ? (localizedMessage ?? copy) : undefined;
}

const browserConnectionCodes = new Set([
  'browser_resource_required',
  'browser_lease_unavailable',
  'browser_control_held',
  'capacity_exceeded',
  'resource_busy'
]);

function refusalCopy(code: string | undefined): string | undefined {
  switch (code) {
    case 'browser_resource_required':
      return interfaceCopy('当前会话还未连接浏览器标签页。请连接要使用的标签页后继续。');
    case 'browser_lease_unavailable':
      return interfaceCopy('当前标签页的连接已失效。请重新连接该标签页后继续。');
    case 'browser_control_held':
      return interfaceCopy('浏览器正在由人工控制。请在浏览器面板选择「交还给智能体」后继续。');
    case 'capacity_exceeded':
      return interfaceCopy(
        '当前节点可同时打开的页面已达上限。请关闭不需要的页面或停止一个资源后重试。'
      );
    case 'resource_busy':
      return interfaceCopy('资源正被占用，请稍后重试。');
    case 'target_changed':
      return interfaceCopy('操作目标已变化，请重新观察后再试。');
    case 'observation_stale':
      return interfaceCopy('画面已发生变化，请重试。');
    case 'capability_unavailable':
      return interfaceCopy('当前资源不支持这个操作。');
    case 'authorization_revoked':
      return interfaceCopy('此资源的使用权限已撤销，请重新授权后继续。');
    case 'permission_required':
      return interfaceCopy('需要先授予所需的系统权限。');
    case 'model_vision_required':
      return interfaceCopy('当前模型不支持读取画面，请切换支持图像的模型。');
    case 'node_offline':
      return interfaceCopy('设备已断开，请等待重新连接。');
    case 'lease_expired':
      return interfaceCopy('控制权已过期，请重新接管。');
    case 'fence_rejected':
      return interfaceCopy('控制权已改变，请重新接管。');
    case 'operation_unknown':
      return interfaceCopy('操作结果无法确认，请重新观察后再试。');
    case 'result_too_large':
      return interfaceCopy('画面或结果超出大小限制。');
    case 'invalid_request':
      return interfaceCopy('操作参数无效，请重新操作。');
    case 'cleanup_failed':
      return interfaceCopy('资源清理未完成，请联系管理员。');
    case 'precondition_node_offline':
      return interfaceCopy('设备节点离线，请等待重新连接。');
    case 'precondition_run_dead':
      return interfaceCopy('所属任务已结束。');
    case 'precondition_login_expired':
      return interfaceCopy('当前登录已失效，请人工接管。');
    case 'precondition_authorization_revoked':
      return interfaceCopy('运行授权已失效。');
    case 'precondition_deadline_passed':
      return interfaceCopy('任务已超过截止时间。');
    case 'precondition_budget_exhausted':
      return interfaceCopy('任务调用次数已用尽。');
    default:
      return undefined;
  }
}

export function toolRetryStopReason(payload: FailurePayload) {
  const failure = payload.failure;
  if (!failure) return undefined;
  return (['repeated_authorization_denial', 'tool_recovery_exhausted'] as const).find((reason) => {
    const diagnostic = 'decision_blocked:' + reason;
    return (
      failure.code === reason ||
      failure.message === reason ||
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
