/** Run failure reasons persisted by the automation dispatcher: admission refusals, session-entry outcomes and ledger failure codes. */
export const automationRunReasonLabels: Record<string, string> = {
  automation_resource_not_executed: '所选方案未成功执行，请查看运行会话。',
  project_not_accessible: '所属项目不可用，请检查项目状态与访问权限。',
  automation_resource_unavailable: '插件方案不可用，请检查插件和方案。',
  plugin_operation_revoked: '插件操作已不可用，请检查插件授权。',
  automation_research_scope_changed: '智能体的来源或工具范围已变化，请重新确认限定来源研究权限。',
  automation_agent_required: '启用前请选择智能体或插件方案。',
  session_entry_target_unavailable: '目标会话不可用，请重新选择会话。',
  automation_delivery_unavailable: '会话输入暂不可用，本次未能执行。',
  local_owner_required: '当前设备未确认所有者，无法执行此任务。',
  automation_delivery_scope_changed: '目标会话或授权范围已变化，请重新确认任务设置。',
  resident_agent_paused: '常驻智能体已暂停，本次未能执行。',
  automation_no_relevant_records: '本次触发没有新的相关记录。',
  automation_source_unavailable: '变更来源暂时不可用，本次未能执行。',
  task_paused: '任务已暂停，本次执行已跳过。',
  task_deleted: '任务已删除，本次执行已跳过。',
  automation_submission_invalid: '任务设置无效，请检查后重新保存。',
  automation_agent_unavailable: '执行智能体不可用，请检查安装与授权',
  automation_model_not_in_publication: '任务的模型已变更，请检查智能体的模型设置。',
  // Admission revalidation (execution resolver) refusals.
  principal_missing: '缺少有效的执行身份，请重新登录后再试。',
  account_disabled: '当前账号已停用，无法执行此任务。',
  release_revoked: '智能体的发布版本已撤销，请重新发布后再执行。',
  installation_uninstalled: '智能体安装已卸载，请重新安装后再执行。',
  agent_pin_drift: '智能体安装版本已变化，请重新确认任务设置。',
  agent_selection_unauthorized: '没有权限使用所选智能体。',
  model_not_authorized: '当前模型不在智能体的发布授权范围内。',
  model_parameters_invalid: '模型参数无效，请检查模型设置。',
  model_parameter_profile_drift: '模型参数配置已变化，请重新确认模型设置。',
  model_route_drift: '模型选择与已发布的设置不一致，请检查模型设置。',
  skill_revoked: '技能已不可用，请检查智能体的技能设置。',
  skill_bytes_missing: '技能文件缺失，请重新安装后再执行。',
  skill_selection_unauthorized: '没有权限使用所选技能。',
  skill_plugin_unavailable: '技能依赖的插件不可用，请检查插件启用状态。',
  graph_semantics_unsupported: '当前智能体不支持此执行方式。',
  binding_digest_drift: '执行配置已变化，请重新确认后再执行。',
  history_invalid: '会话历史无法用于本次执行。',
  history_access_denied: '没有权限读取本次执行的会话历史。',
  history_drift: '会话历史已变化，请重新发起本次执行。',
  credential_revoked: '授权凭证已失效，请重新授权后再试。',
  account_scope_narrowed: '账号权限范围已收窄，本次未能执行。',
  connector_unauthorized: '连接账号授权不可用，请重新授权后再试。',
  // Session-entry admission refusals and blocked input reasons.
  permission_denied: '没有权限向目标会话发送输入。',
  session_not_found: '目标会话不存在，请重新选择会话。',
  session_not_writable: '目标会话当前不可写入，本次未能送达。',
  session_busy: '目标会话正忙，本次未能送达。',
  queue_capacity_exceeded: '目标会话队列已满，本次未能送达。',
  execution_service_conflict: '目标会话的执行服务暂不可用，本次未能送达。',
  target_settled: '目标会话已结束，本次未能送达。',
  target_settled_queued: '目标会话已结束，输入已排队等待处理。',
  plan_review_stale: '计划审核已过期，请重新确认后再试。',
  submission_conflict: '提交内容与已有请求冲突，请检查后再试。',
  draft_invalid: '提交草稿无效，请重新填写后再试。',
  debug_quota_exceeded: '调试额度已用完，本次未能执行。',
  goal_state_changed: '目标状态已变化，请重新确认后再试。',
  discussion_audience_changed: '讨论范围已变化，请重新确认后再试。',
  discussion_reference_changed: '讨论引用的内容已变化，请重新确认后再试。',
  control_revision_conflict: '会话状态已更新，请刷新后再试。',
  // Ledger RunFailureCode vocabulary (and execution_canceled when a run carries no failure).
  execution_canceled: '本次执行已取消。',
  task_blocked: '任务被阻止，本次未执行。',
  budget_exhausted: '本次执行已达到预算上限。',
  unknown_side_effect: '有一项操作的结果未确认，请先核对操作结果再重试。',
  model_unavailable: '执行模型当前不可用，请检查智能体的模型设置。',
  provider_truncated: '模型输出被截断，本次结果不完整。',
  internal_error: '执行时发生内部错误，请查看运行会话。',
  bridge_receipt_failed: '执行回执未能确认，请查看运行会话。',
  bridge_settled_failed: '执行结算未能确认，请查看运行会话。',
  history_unavailable: '读取会话历史失败，本次未能继续。',
  recovery_unavailable: '本次执行未能恢复，可在会话中继续。',
  // session-entry outcome reasons for a session-targeted (owner_review) run.
  session_stopped: '目标会话已停止或暂停，本次未能执行。',
  question_continuation_refused: '会话追问的后续输入被拒绝，本次未能继续。',
  steer_not_supported: '目标会话不接受追加输入，本次未能送达。',
  delivery_unavailable: '会话输入暂时无法送达，本次未能执行。'
};

/** session-entry emits `session_input_<status>` and `delivery_attempt_<n>:<cause>`
 *  for a session-targeted run; name both families so no raw code reaches a surface. */
export function automationRunReasonLabel(reason: string): string | undefined {
  if (Object.hasOwn(automationRunReasonLabels, reason)) return automationRunReasonLabels[reason]!;
  if (reason.startsWith('session_entry_refused:')) {
    const code = reason.slice('session_entry_refused:'.length);
    return Object.hasOwn(automationRunReasonLabels, code)
      ? automationRunReasonLabels[code]!
      : '目标会话拒绝了本次输入，请检查会话权限和状态。';
  }
  const input = /^session_input_(.+)$/.exec(reason);
  if (input)
    return input[1] === 'canceled'
      ? '本次执行已取消。'
      : input[1] === 'rejected'
        ? '会话输入被拒绝，本次未能执行。'
        : '会话输入未能完成，本次未能执行。';
  const delivery = /^delivery_attempt_\d+:(.+)$/.exec(reason);
  if (delivery) {
    const cause = delivery[1]!;
    return Object.hasOwn(automationRunReasonLabels, cause)
      ? automationRunReasonLabels[cause]!
      : '会话输入暂时无法送达，本次未能执行。';
  }
  return undefined;
}
