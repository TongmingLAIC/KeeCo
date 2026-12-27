import { readErrorMessage } from './errors';
import { describe, expect, it } from 'vitest';
import { setupI18n } from '../i18n';
import {
  ApiError,
  apiLoginAttempt,
  apiOrgValidationIssues,
  apiProblemCode,
  localizedApiErrorMessage
} from './errors';

describe('apiProblemCode', () => {
  it('reads the stable gateway problem identifier', () => {
    expect(
      apiProblemCode(
        new ApiError(400, 'retry without streaming', {
          code: 'gateway_protocol_fallback_required'
        })
      )
    ).toBe('gateway_protocol_fallback_required');
  });

  it('prefers the gateway classification without overwriting the upstream code', () => {
    const body = {
      code: 'upstream_busy',
      error: { message: 'private upstream failure', code: 'provider_overloaded' }
    };

    expect(
      apiProblemCode(
        new ApiError(503, 'private upstream failure', body, { gatewayCode: 'E200006' })
      )
    ).toBe('E200006');
    expect(body.code).toBe('upstream_busy');
    expect(body.error.code).toBe('provider_overloaded');
  });
});

describe('apiOrgValidationIssues', () => {
  it('reads public organization snapshot issues', () => {
    expect(
      apiOrgValidationIssues(
        new ApiError(422, 'Organization data contains validation errors. [invalid_org_snapshot]', {
          code: 'invalid_org_snapshot',
          issues: [
            {
              code: 'unknown_parent_department',
              path: 'departments.d1.parentExternalId',
              message: 'parent missing'
            },
            { code: 1, path: 'bad', message: 'ignored' }
          ]
        })
      )
    ).toEqual([
      {
        code: 'unknown_parent_department',
        path: 'departments.d1.parentExternalId',
        message: 'parent missing'
      }
    ]);
  });

  it('returns no issues when the problem has none', () => {
    expect(
      apiOrgValidationIssues(
        new ApiError(503, 'unavailable', { code: 'feishu_org_request_failed' })
      )
    ).toEqual([]);
  });
});

describe('enterprise and identity error code translations', () => {
  it.each([
    ['code_not_found', '企业邀请码不存在。'],
    ['code_revoked', '企业邀请码已撤销。'],
    ['code_expired', '企业邀请码已过期。'],
    ['not_organization', '当前空间不是企业，无法使用企业邀请码。'],
    ['already_member', '你已经是该企业成员。'],
    ['account_authentication_required', '请先登录账号，再继续操作。'],
    ['identity_unavailable', '身份服务暂不可用，请稍后重试。']
  ])('translates %s instead of leaking the English server message', async (code, expected) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'Enterprise code server message';
    const error = new ApiError(404, message, { error: { code, message } });
    expect(error.message).toBe(expected);
    expect(error.message).not.toContain(message);
  });
});

describe('account participation error code translations', () => {
  it.each([
    ['context_unavailable', '当前工作空间不可用'],
    ['context_pending', '邀请尚未接受'],
    ['enterprise_authentication_required', '需要完成企业身份验证'],
    ['context_selection_required', '请选择要进入的工作空间'],
    ['context_switching_removed', '所选工作空间已切换或移除'],
    ['personal_context_requires_deletion', '个人空间不能退出'],
    ['last_administrator', '最后一位管理员']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'Account or resource authorization is not available.';
    const nested = new ApiError(403, message, { error: { code, message } });
    expect(nested.message).toContain(phrase);
    expect(nested.message).not.toContain(message);
    const flat = new ApiError(403, code, { error: code, code });
    expect(flat.message).toContain(phrase);
    expect(flat.message).not.toContain(code);
  });
});

describe('availability and gateway key error code translations', () => {
  it.each([
    ['email_otp_unavailable', '当前部署未启用邮箱验证码登录'],
    ['password_reset_unavailable', '当前部署未启用密码重置'],
    ['org_sync_unavailable', '组织同步未能完成'],
    ['update_failed', '保存失败'],
    ['invalid_provider', '服务提供商无效'],
    ['seal_failed', '密钥加密失败'],
    ['api_manage_required', '没有管理 API 的权限'],
    ['gateway_api_key_not_found', 'API Key 不存在'],
    ['gateway_api_key_forbidden', '当前服务账号无权执行此操作'],
    ['gateway_unavailable', '密钥服务暂不可用'],
    ['invalid_gateway_api_key_request', 'API Key 请求无效'],
    ['gateway_key_expired', 'API Key 已过期'],
    ['gateway_key_revoked', 'API Key 已撤销'],
    ['gateway_key_rotation_due', 'API Key 需要轮换']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(503, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('organization sync error code translations', () => {
  it.each([
    ['invalid_snapshot', '组织数据快照无效或已过期'],
    ['org_provider_unavailable', '飞书通讯录来源配置或凭据不可用'],
    ['org_snapshot_too_large', '组织数据快照过大'],
    ['org_source_reader_closed', '目录来源验证已结束'],
    ['organization_required', '组织同步只能用于企业空间'],
    ['replace_confirmation_required', '替换同步需要先确认'],
    ['idempotency_conflict', '相同请求的内容不一致'],
    ['invalid_sync_request', '组织同步请求无效'],
    ['snapshot_conflict', '预览已过期或内容已变化'],
    ['source_organization_conflict', '同步来源已切换到其他企业'],
    ['target_team_missing', '同步目标团队不存在'],
    ['target_team_conflict', '同步目标团队不可用'],
    ['org_membership_conflict', '来源成员关系已不属于当前企业'],
    ['org_email_conflict', '成员邮箱与已有账号或企业成员关系冲突']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('skill error code translations', () => {
  it.each([
    ['invalid_skill', '技能信息无效'],
    ['skill_source_unavailable', '技能来源暂不可用'],
    ['skill_forbidden', '没有管理技能的权限'],
    ['skill_unauthorized', '请先登录后再操作技能'],
    ['skill_not_found', '技能不存在或当前不可访问'],
    ['skill_conflict', '技能内容已变化'],
    ['skill_key_conflict', '技能标识已被占用'],
    ['skill_unavailable', '技能服务暂不可用'],
    ['skill_archived', '技能已归档'],
    ['skill_revoked', '技能修订已停用'],
    ['skill_bytes_missing', '技能文件缺失'],
    ['revision_not_found', '技能版本不存在'],
    ['invalid_revision', '技能版本无效'],
    ['invalid_manifest', '技能清单无效'],
    ['invalid_draft', '技能草稿无效'],
    ['invalid_asset', '技能附件无效'],
    ['hub_unavailable', '技能社区服务暂不可用'],
    ['business_operation_not_implemented', '当前部署未提供此功能']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('knowledge error code translations', () => {
  it.each([
    ['tenant_context_required', '工作区'],
    ['knowledge_unavailable', '知识库服务暂不可用'],
    ['knowledge_forbidden', '没有访问或修改该知识库的权限'],
    ['knowledge_name_required', '知识库名称'],
    ['knowledge_owner_required', '个人知识库需要登录'],
    ['knowledge_visibility_invalid', '知识库可见范围无效'],
    ['knowledge_engine_config_immutable', '索引设置绑定后不可修改'],
    ['knowledge_engine_config_invalid', '引擎配置无效'],
    ['knowledge_engine_unavailable', '检索引擎暂不可用'],
    ['knowledge_disabled', '知识库已停用'],
    ['knowledge_index_unavailable', '索引尚未就绪'],
    ['knowledge_query_required', '要检索的内容'],
    ['knowledge_retrieval_failed', '检索失败'],
    ['knowledge_source_identity_missing', '缺少来源文档'],
    ['knowledge_result_invalid', '检索结果格式无效'],
    ['knowledge_document_name_required', '文档名称'],
    ['knowledge_document_not_found', '文档不存在'],
    ['chunk_content_required', '内容片段'],
    ['chunk_content_too_large', '超过长度上限'],
    ['chunk_id_required', '缺少内容片段标识'],
    ['resource_not_found', '资源不存在'],
    ['resource_conflict', '资源已存在'],
    ['invalid_limit', '数量限制参数无效'],
    ['upload_file_required', '要上传的文件'],
    ['upload_name_required', '文档名称'],
    ['upload_type_unsupported', '不支持该文件类型'],
    ['upload_read_failed', '读取上传文件失败'],
    ['upload_too_large', '超过大小上限']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('model catalog error code translations', () => {
  it.each([
    ['modelhub_not_found', '不存在'],
    ['modelhub_unavailable', '暂不可用'],
    ['modelhub_conflict', '已变化'],
    ['modelhub_unauthorized', '权限'],
    ['modelhub_invalid_request', '请求无效'],
    ['modelhub_protocol_unsupported', '协议'],
    ['modelhub_credential_unavailable', '密钥']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('external agent and project error code translations', () => {
  it.each([
    ['external_agent_read_only', '只读'],
    ['external_agent_unavailable', '不可用'],
    ['invalid_agent_setting', '设置无效'],
    ['agent_availability_changed', '已变化'],
    ['invalid_native_session', '原会话信息无效'],
    ['native_session_resume_unavailable', '无法继续这段原生会话'],
    ['native_session_open_failed', '打开原会话失败'],
    ['native_observation_expired', '已过期'],
    ['origin_required', '请求来源'],
    ['invalid_connection', '连接设置无效'],
    ['invalid_model', '模型名称无效'],
    ['invalid_login_code', '登录验证码无效'],
    ['invalid_project_request', '项目目录请求无效'],
    ['project_picker_busy', '目录选择器']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less conflict response instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(409, 'Conflict', { error: { code: 'project_picker_busy' } });
    expect(error.message).toContain('目录选择器');
    expect(error.message).not.toContain('Conflict');
  });
});

describe('billing and quota error code translations', () => {
  it.each([
    ['billing_account_attribution_conflict', '账号归属'],
    ['billing_calendar_unavailable', '计费日历'],
    ['billing_dispatch_in_progress', '正在处理中'],
    ['billing_display_overflow', '超出可显示范围'],
    ['billing_exchange_rate_unavailable', '汇率'],
    ['billing_legacy_limit_conflict', '历史额度'],
    ['billing_legacy_policy_conflict', '历史计费策略'],
    ['billing_media_price_unavailable', '媒体计费单价'],
    ['billing_period_unavailable', '计费周期'],
    ['billing_policy_unavailable', '计费策略'],
    ['billing_price_snapshot_required', '价格快照'],
    ['billing_price_unavailable', '模型价格'],
    ['billing_receipt_conflict', '计费凭证已变化'],
    ['billing_receipt_identity_conflict', '计费凭证与当前请求不一致'],
    ['billing_reconciliation_not_retryable', '无法重试'],
    ['billing_reconciliation_unavailable', '计费对账'],
    ['billing_request_already_reserved', '已完成额度预占'],
    ['billing_reservation_missing', '额度预占记录'],
    ['billing_reservation_not_extendable', '无法延长'],
    ['billing_reservation_not_releasable', '无法释放'],
    ['billing_reservation_released', '额度预占已释放'],
    ['billing_reservation_unavailable', '额度预占服务'],
    ['billing_source_conflict', '计费来源'],
    ['billing_subject_unavailable', '计费主体'],
    ['billing_team_hierarchy_invalid', '团队层级'],
    ['cost_scope_mismatch', '费用查询范围'],
    ['invalid_billing_estimate', '计费预估'],
    ['invalid_billing_month', '月份格式无效'],
    ['invalid_billing_receipt', '计费凭证无效'],
    ['invalid_cost_range', '费用查询时间范围'],
    ['invalid_quota', '额度设置无效'],
    ['monthly_quota_exceeded', '本月可用额度不足'],
    ['quota_has_pending_usage', '待确认的用量预占'],
    ['quota_historical_usage_requires_adjustment', '历史用量'],
    ['quota_not_found', '额度记录'],
    ['quota_policy_unavailable', '额度策略'],
    ['quota_subject_unavailable', '额度对象']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less quota refusal instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(400, 'Bad Request', { error: { code: 'invalid_quota' } });
    expect(error.message).toContain('额度设置无效');
    expect(error.message).not.toContain('Bad Request');
  });
});

describe('data, usage and request error code translations', () => {
  it.each([
    ['invalid_security_policy', '安全策略无效'],
    ['agent_launch_unavailable', '暂不支持启动智能体'],
    ['channel_binding_invalid', '通道绑定请求无效'],
    ['channel_binding_unavailable', '通道绑定服务'],
    ['sandbox_service_unavailable', '沙箱服务工作区'],
    ['unsupported_platform_filter', '不支持该筛选条件'],
    ['invalid_platform_tenant', '企业标识无效'],
    ['invalid_month', '月份格式无效'],
    ['data_account_unavailable', '数据账号'],
    ['data_settings_invalid', '数据设置无效'],
    ['data_settings_conflict', '其他窗口更新'],
    ['data_embedding_model_unavailable', '嵌入模型'],
    ['invalid_cursor', '分页参数无效'],
    ['invalid_source', '资料标识无效'],
    ['unauthenticated', '登录状态已失效'],
    ['invalid_query', '查询参数无效']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less bad request instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(400, 'Bad Request', { error: { code: 'invalid_query' } });
    expect(error.message).toContain('查询参数无效');
    expect(error.message).not.toContain('Bad Request');
  });
});

describe('agent and authoring error code translations', () => {
  it.each([
    ['agent_not_found', '未找到此智能体'],
    ['agent_draft_not_found', '未找到此智能体草稿'],
    ['agent_editor_document_not_found', '编辑文档'],
    ['agent_revision_not_found', '修订版本'],
    ['agent_candidate_not_found', '候选版本'],
    ['agent_decision_not_found', '审批决定'],
    ['agent_release_not_found', '发布版本'],
    ['agent_installation_not_found', '安装记录'],
    ['agent_installation_uninstalled', '已卸载'],
    ['agent_version_conflict', '版本已变化'],
    ['agent_idempotency_conflict', '与之前的提交冲突'],
    ['agent_name_conflict', '名称已被占用'],
    ['agent_spec_not_valid', '未通过校验'],
    ['agent_invalid', '智能体请求无效'],
    ['agent_binding_drift', '绑定的内容或版本已变化'],
    ['agent_graph_unsupported', '不支持此智能体的图定义'],
    ['agent_release_revoked', '此版本已撤销'],
    ['agent_approval_required', '缺少有效的审批'],
    ['agent_approval_revoked', '审批已撤销'],
    ['agent_approval_unverified', '服务端校验'],
    ['agent_validation_unavailable', '服务端校验暂不可用'],
    ['agent_validation_expired', '校验已过期'],
    ['agent_creation_identity_unavailable', '创建者身份'],
    ['agent_creation_identity_invalid', '创建者身份无效'],
    ['agent_creation_evidence_invalid', '创建凭证'],
    ['agent_source_evidence_invalid', '来源凭证'],
    ['agent_derivation_forbidden', '派生的权限'],
    ['agent_deletion_confirmation_required', '发布版本和安装记录'],
    ['agent_lifecycle_required_field_missing', '生命周期配置'],
    ['agent_attachment_unavailable', '智能体附件'],
    ['agent_attachment_parse_unavailable', '解析此类型的附件'],
    ['agent_debug_unavailable', '调试快照'],
    ['authoring_assist_failed', 'AI 自动创建未完成'],
    ['invalid_request_body', '请求内容格式无效']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less agent not-found instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'agent_not_found' } });
    expect(error.message).toContain('未找到此智能体');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('workflow, construction and native error code translations', () => {
  it.each([
    ['workflow_not_found', '未找到此工作流'],
    ['workflow_draft_not_found', '工作流草稿'],
    ['workflow_editor_document_not_found', '编辑文档'],
    ['workflow_revision_not_found', '修订版本'],
    ['workflow_snapshot_not_found', '工作流快照'],
    ['workflow_candidate_not_found', '候选版本'],
    ['workflow_decision_not_found', '审批决定'],
    ['workflow_release_not_found', '发布版本'],
    ['workflow_runtime_revision_not_found', '运行版本'],
    ['workflow_debug_revision_not_found', '调试版本'],
    ['workflow_debug_revision_expired', '调试版本已过期'],
    ['workflow_debug_trigger_not_admissible', '触发方式不适用'],
    ['workflow_import_invalid', '导入文件无效'],
    ['workflow_authorization_mode_invalid', '授权模式无效'],
    ['workflow_installation_conflict', '工作流安装已变化'],
    ['workflow_installation_not_authorized', '没有访问此工作流安装的权限'],
    ['workflow_installation_not_found', '未找到此工作流安装记录'],
    ['workflow_installation_removed', '安装已移除'],
    ['workflow_runtime_unavailable', '不支持工作流运行'],
    ['workflow_input_invalid', '输入不符合此版本要求'],
    ['workflow_node_input_invalid', '节点输入'],
    ['workflow_node_output_invalid', '节点输出'],
    ['workflow_node_kind_unsupported', '不支持此节点类型'],
    ['workflow_admission_failed', '执行未能启动'],
    ['workflow_execution_idempotency_conflict', '已用于另一份工作流输入'],
    ['workflow_idempotency_conflict', '已用于另一份工作流输入'],
    ['workflow_unauthorized', '没有管理此工作流的权限'],
    ['model_dependency_unavailable', '依赖的模型当前不可用'],
    ['construction_invalid', '构建请求无效'],
    ['construction_not_found', '未找到构建记录'],
    ['construction_output_unavailable', '构建结果暂不可用'],
    ['construction_source_invalid', '构建来源无效'],
    ['construction_unavailable', '构建服务暂不可用'],
    ['construction_execution_conflict', '构建状态已变化'],
    ['construction_idempotency_conflict', '与已有记录冲突'],
    ['construction_candidate_ineligible', '不符合生成候选版本的条件'],
    ['construction_draft_version_conflict', '草稿版本已变化'],
    ['construction_source_snapshot_binding_conflict', '来源快照与当前构建不一致'],
    ['construction_unauthorized', '没有执行外部构建的权限'],
    ['native_artifact_invalid', '本机产物无效'],
    ['native_build_artifact_conflict', '本机构建产物冲突'],
    ['native_build_forbidden', '没有构建本机智能体的权限'],
    ['native_build_too_large', '超出大小上限'],
    ['native_graph_invalid', '本机图定义无效']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less workflow not-found instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'workflow_not_found' } });
    expect(error.message).toContain('未找到此工作流');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('plugin, installation, catalog and channel error code translations', () => {
  it.each([
    ['plugin_catalog_unavailable', '插件目录暂不可用'],
    ['plugin_catalog_query_invalid', '插件目录查询参数无效'],
    ['plugin_invalid', '插件请求无效'],
    ['plugin_definition_not_found', '未找到插件定义'],
    ['plugin_provider_revision_not_found', '未找到插件提供方版本'],
    ['plugin_resolution_candidate_required', '需要先创建候选版本'],
    ['plugin_provider_selection_invalid', '插件提供方选择无效'],
    ['plugin_provider_selection_duplicate', '重复选择'],
    ['plugin_provider_selection_incomplete', '每个插件绑定都需要'],
    ['plugin_dependency_unresolved', '插件依赖未解析'],
    ['plugin_definition_mismatch', '插件定义或内容已变化'],
    ['plugin_definition_conflict', '插件定义与已保存内容冲突'],
    ['plugin_provider_conflict', '插件提供方冲突'],
    ['plugin_resolution_binding_conflict', '插件解析绑定冲突'],
    ['plugin_provider_revoked', '插件提供方已撤销'],
    ['plugin_operation_not_allowed', '插件不允许此操作'],
    ['plugin_materialization_unavailable', '插件装配暂不可用'],
    ['candidate_configuration_invalid', '候选配置无效'],
    ['candidate_configuration_target_invalid', '缺少候选版本配置目标'],
    ['candidate_configuration_not_found', '未找到候选配置'],
    ['candidate_configuration_resolvers_unavailable', '候选配置解析服务暂不可用'],
    ['candidate_configuration_binding_conflict', '候选版本已绑定到其他配置'],
    ['candidate_configuration_artifact_missing', '候选配置缺少产物依赖'],
    ['artifact_revision_not_found', '未找到产物修订版本'],
    ['deployment_dependency_unresolved', '部署依赖未解析'],
    ['plugin_resolution_identity_mismatch', '插件解析与候选配置不匹配'],
    ['plugin_resolution_duplicate', '插件解析重复'],
    ['plugin_resolution_unreferenced', '包含未声明的插件解析'],
    ['plugin_permission_contracted', '插件不再允许已解析的操作'],
    ['plugin_provider_schema_drift', '插件提供方定义已变化'],
    ['validation_evidence_invalid', '校验凭证无效'],
    ['validation_suite_not_required', '校验套件不在此候选版本中'],
    ['evidence_producer_identity_required', '需要已认证的校验凭证提供方'],
    ['evidence_producer_suite_forbidden', '无权为此校验套件提供凭证'],
    ['evidence_binding_conflict', '校验凭证冲突'],
    ['installation_configuration_unavailable', '安装配置服务暂不可用'],
    ['installation_configuration_target_invalid', '安装配置目标无效'],
    ['installation_configuration_unknown', '安装配置包含未知参数'],
    ['installation_configuration_duplicate', '安装配置包含重复参数'],
    ['installation_configuration_value_invalid', '安装配置参数值无效'],
    ['installation_configuration_secret_invalid', '安装配置密钥引用无效'],
    ['installation_configuration_type_invalid', '安装配置参数类型无效'],
    ['installation_configuration_not_supported', '已安装版本不支持此配置'],
    ['installation_configuration_corrupt', '安装配置数据不一致'],
    ['installation_configuration_generation_conflict', '安装配置代际已变化'],
    ['installation_manifest_invalid', '已安装产物清单无效'],
    ['installation_manifest_digest_mismatch', '已安装产物清单摘要不一致'],
    ['session_plugin_catalog_unavailable', '会话插件目录暂不可用'],
    ['invalid_catalog_query', '目录查询无效'],
    ['catalog_unavailable', '目录服务暂不可用'],
    ['catalog_access_denied', '没有访问此目录的权限'],
    ['session_composition_invalid', '会话插件组合无效'],
    ['session_composition_unavailable', '会话插件组合暂不可用'],
    ['capability_settings_retired', '此能力设置已停用'],
    ['invalid_task_delegation', '任务委派请求无效'],
    ['task_authorization_conflict', '任务授权已变化'],
    ['legacy_conversation_read_only', '旧版会话已只读'],
    ['channel_identity_unbound', '通道身份尚未绑定'],
    ['channel_rate_limited', '通道请求过于频繁'],
    ['invalid_channel_event', '通道事件内容无效']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less retired capability route instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(410, 'Gone', { error: { code: 'capability_settings_retired' } });
    expect(error.message).toContain('已停用');
    expect(error.message).not.toContain('Gone');
  });
});

describe('MCP, library, device, session and channel error code translations', () => {
  it.each([
    ['mcp_invalid_request', 'MCP 请求无效'],
    ['mcp_unauthorized', '需要 MCP 管理权限'],
    ['mcp_installation_missing', '未找到此 MCP 安装记录'],
    ['mcp_platform_error', 'MCP 平台操作未完成'],
    ['input_request_missing', '未找到此补充输入请求'],
    ['not_authorized', '当前身份没有执行此操作的权限'],
    ['authority_unavailable', '授权服务暂不可用'],
    ['approval_conflict', '连接授权已变化'],
    ['approval_missing', '未找到连接授权'],
    ['installation_changed', '插件安装已变化'],
    ['component_missing', '未找到此插件组件'],
    ['endpoint_not_approved', '此连接地址尚未获得授权'],
    ['credential_header_forbidden', '请求头或环境变量'],
    ['unsupported_profile', '不支持此连接协议'],
    ['stdio_host_missing', '暂不支持本机程序连接'],
    ['executable_not_approved', '本机程序尚未获得运行授权'],
    ['spawn_failed', '插件程序启动失败'],
    ['library_unavailable', '无权读取记忆库内容'],
    ['library_not_found', '无法读取此内容'],
    ['library_read_failed', '记忆库内容读取失败'],
    ['document_source_unavailable', '无法定位这份文档的索引来源'],
    ['document_changed', '文档内容已变化'],
    ['console_grant_changed', '图谱授权已变更'],
    ['library_index_rebuild_required', '记忆库索引需要在 LinkeeMem 中重建'],
    ['experience_request_failed', '记忆库请求未完成'],
    ['session_memory_invalid', '会话记忆内容无效'],
    ['session_memory_conflict', '会话记忆已变化'],
    ['session_not_found', '会话不存在'],
    ['attachment_content_changed', '附件内容已更新'],
    ['attachment_parse_changed', '附件解析版本已更新'],
    ['document_not_found', '未找到此文档或附件'],
    ['device_access_revoked', '设备授权已失效'],
    ['device_authorization_unavailable', '设备授权请求无效'],
    ['web_login_required', '请先在 Web 登录'],
    ['invalid_code', '授权码格式无效'],
    ['authorization_unavailable', '授权码已过期'],
    ['origin_mismatch', '无法核对当前网页地址'],
    ['management_session_required', '当前管理授权已到期'],
    ['origin_denied', '请在 KeeCo 网页中操作'],
    ['client_asset_unavailable', '插件资源暂不可用'],
    ['channel_event_unavailable', '通道事件服务暂不可用'],
    ['channel_binding_rejected', '通道身份绑定未通过'],
    ['channel_admission_unavailable', '通道消息服务暂不可用'],
    ['channel_not_registered', '尚未配置此通道提供方'],
    ['channel_unauthorized', '需要企业管理员权限'],
    ['channel_bot_link_unavailable', '通道机器人链接暂不可用'],
    ['channel_event_unauthorized', '通道事件验证未通过']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less missing session instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'session_not_found' } });
    expect(error.message).toContain('会话不存在');
    expect(error.message).not.toContain('Not Found');
  });

  it('translates a top-level origin refusal instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(403, 'Forbidden', { code: 'origin_denied' });
    expect(error.message).toContain('请在 KeeCo 网页中操作');
    expect(error.message).not.toContain('Forbidden');
  });
});

describe('runtime, plugin platform, gateway and operations error code translations', () => {
  it.each([
    ['runtime_session_not_found', '未找到此运行时会话'],
    ['runtime_session_expired', '已过期或已关闭'],
    ['runtime_session_stale', '已安装的发布已变化'],
    ['execution_input_invalid', '无法生成有效的执行输入'],
    ['execution_conflict', '已对应另一份执行'],
    ['plugin_not_in_publication', '不在已安装的发布中'],
    ['execution_authority_unavailable', '执行服务暂不可用'],
    ['runtime_unavailable', '缺少必要的运行能力'],
    ['build_environment_diagnostics_unavailable', '构建环境诊断暂不可用'],
    ['execution_not_terminal', '执行尚未结束'],
    ['execution_configuration_immutable', '运行中的执行保留原配置'],
    ['runtime_session_not_migrated', '无法手动执行'],
    ['plugin_invalid_request', '插件请求无效'],
    ['plugin_unauthorized', '需要企业管理员权限'],
    ['plugin_content_store_unavailable', '未装配插件内容存储'],
    ['plugin_catalog_forbidden', '无权访问插件目录'],
    ['plugin_invalid_state', '当前状态不允许此操作'],
    ['plugin_not_found', '未找到此插件或插件包'],
    ['plugin_conflict', '插件内容或安装状态冲突'],
    ['plugin_control_version_conflict', '插件安装已变化'],
    ['plugin_withdrawn', '此插件包已撤回'],
    ['plugin_dependency_cycle', '插件依赖存在循环'],
    ['plugin_dependency_missing', '缺少插件依赖'],
    ['plugin_dependency_conflict', '插件依赖版本冲突'],
    ['plugin_peer_conflict', '对等依赖不兼容'],
    ['plugin_untrusted_activation', '未受信任的插件包'],
    ['plugin_activation_failed', '插件启用失败'],
    ['plugin_release_failed', '插件停用失败'],
    ['invalid_api_key', '需要有效的网关 API Key'],
    ['gateway_unauthorized', '才能访问网关'],
    ['gateway_protocol_unavailable', '此请求需要原生模型网关'],
    ['model_dispatch_unavailable', '模型推理服务暂不可用'],
    ['gateway_history_unavailable', '聊天记录读取服务尚未装配'],
    ['security_rule_denied', '网关安全策略拒绝'],
    ['output_policy_unsupported_transport', '仅支持非流式 JSON 响应'],
    ['video_gateway_unavailable', '视频生成服务暂不可用'],
    ['invalid_video_request', '视频请求无效'],
    ['model_dispatch_failed', '模型调用失败'],
    ['gateway_invalid_request', '网关请求无效'],
    ['gateway_scope_denied', '无权访问所选模型或来源地址'],
    ['ops_store_unavailable', '运维数据暂不可用'],
    ['capability_unavailable', '暂不支持此运维能力'],
    ['matter_unavailable', '事项服务暂不可用'],
    ['matter_invalid', '事项请求无效'],
    ['harness_diagnostics_forbidden', '需要平台可见性授权'],
    ['sandbox_fleet_unavailable', '尚未装配沙箱舰队适配器'],
    ['sandbox_not_found', '未找到此沙箱'],
    ['artifact_invalid', '产物请求无效'],
    ['artifact_not_found', '未找到此产物'],
    ['team_name_conflict', '同一上级团队下已存在同名团队']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less plugin refusal instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(403, 'Forbidden', { code: 'plugin_unauthorized' });
    expect(error.message).toContain('需要企业管理员权限');
    expect(error.message).not.toContain('Forbidden');
  });

  it('translates a message-less video refusal instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(400, 'Bad Request', { error: { code: 'invalid_video_request' } });
    expect(error.message).toContain('视频请求无效');
    expect(error.message).not.toContain('Bad Request');
  });
});

describe('transport, interaction precondition, discovery and workflow error code translations', () => {
  it.each([
    ['sync_version_unsupported', '同步协议版本不受支持'],
    ['sync_not_found', '未找到此同步记录或传输任务'],
    ['sync_scope_mismatch', '同步请求与当前范围不匹配'],
    ['claim_source_unbound', '当前身份尚未绑定账号'],
    ['claim_material_invalid', '认领材料无效'],
    ['claim_material_unknown', '未找到此认领材料'],
    ['claim_source_not_caller', '认领来源账号不是当前登录身份'],
    ['claim_verified_material_required', '需要已验证的认领材料'],
    ['claim_control_unsupported', '当前设备不支持认领控制'],
    ['claim_remote_proof_unresolvable', '无法验证远程认领凭据'],
    ['claim_authorization_refused', '认领授权未通过'],
    ['exit_facts_unreadable', '无法读取退出信息'],
    ['delegation_principal_denied', '委派凭据被拒绝'],
    ['delegation_version_unsupported', '委派协议版本不受支持'],
    ['connection_version_unsupported', '设备连接协议版本不受支持'],
    ['precondition_node_offline', '设备节点离线'],
    ['precondition_run_dead', '所属任务已结束'],
    ['precondition_login_expired', '当前登录已失效'],
    ['precondition_authorization_revoked', '运行授权已失效'],
    ['precondition_deadline_passed', '任务已超过截止时间'],
    ['precondition_budget_exhausted', '任务调用次数已用尽'],
    ['plugin_resolution_forbidden', '无权解析插件'],
    ['plugin_operation_not_available', '插件未提供所需操作'],
    ['local_origin_required', '需要从本机应用访问'],
    ['computer_account_required', '需要当前账号且从 KeeCo 页面操作'],
    ['invalid_computer_setting', '电脑使用设置无效'],
    ['computer_setting_unavailable', '电脑使用设置已变化'],
    ['discovery_invalid_request', '设备发现请求无效'],
    ['discovery_unavailable', '设备发现服务暂不可用'],
    ['sso_provider_unavailable', '当前环境未接入单点登录提供方'],
    ['host_capability_unavailable', '当前宿主暂不支持此能力'],
    ['mcp_endpoint_unresolved', '无法解析服务域名'],
    ['workflow_installation_unavailable', '工作流运行服务暂不可用'],
    ['workflow_interaction_invalid', '工作流交互请求无效'],
    ['workflow_interaction_not_found', '未找到此工作流交互记录'],
    ['workflow_interaction_conflict', '工作流交互内容已变化'],
    ['workflow_interaction_forbidden', '无权执行此工作流交互'],
    ['starmap_access_denied', '无权访问星图'],
    ['starmap_group_invalid', '智能体群参数无效'],
    ['invalid_team_input', '团队空间请求无效'],
    ['owner_item_invalid', '事项请求无效'],
    ['report_not_found', '未找到此报告'],
    ['skill_upgrade_not_found', '未找到此技能升级请求'],
    ['recommendations_unavailable', '当前环境暂不可用推荐']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less local origin refusal instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(403, 'Forbidden', { error: { code: 'local_origin_required' } });
    expect(error.message).toContain('需要从本机应用访问');
    expect(error.message).not.toContain('Forbidden');
  });
});

describe('video, enterprise resource, team space and resident agent error code translations', () => {
  it.each([
    ['video_not_found', '未找到此视频任务'],
    ['video_queue_full', '视频任务队列已满'],
    ['video_adapter_unavailable', '视频生成适配器暂不可用'],
    ['video_operation_unsupported', '视频服务不支持此操作'],
    ['video_invalid_result', '视频生成返回了无效结果'],
    ['video_invalid_file', '视频生成返回的文件无效'],
    ['video_idempotency_conflict', '视频任务请求与已有任务冲突'],
    ['video_cancel_unsupported', '此视频任务不支持取消'],
    ['video_result_not_ready', '视频结果尚未就绪'],
    ['video_provider_unavailable', '视频模型供应商暂不可用'],
    ['video_provider_invalid', '视频请求不符合模型供应商要求'],
    ['video_submit_rejected', '视频模型供应商拒绝了此任务'],
    ['invalid_resource_grant_request', '资源授权请求无效'],
    ['resource_grant_denied', '无权管理企业资源授权'],
    ['resource_grant_conflict', '企业资源授权已变化'],
    ['invalid_resource_request', '资源请求格式无效'],
    ['resource_request_denied', '无权处理此企业资源申请'],
    ['resource_request_conflict', '企业资源申请已变化'],
    ['resource_request_too_large', '企业资源申请超出大小限制'],
    ['team_forbidden', '无权访问此团队空间'],
    ['last_team_owner', '不能移除团队空间的最后一个所有者'],
    ['identity_conflict', '身份信息冲突'],
    ['invitation_used', '此团队邀请已被使用'],
    ['invitation_unavailable', '团队邀请无效或已失效'],
    ['account_resolution_required', '会话未能解析到权威账号'],
    ['account_claim_state_unavailable', '账号关联状态暂不可用'],
    ['claim_plan_shape_mismatch', '认领计划内容与服务端不一致'],
    ['claim_material_expired', '认领材料已过期'],
    ['use_installation_switch', '请改用安装开关'],
    ['model_realtime_invalid', '实时连接请求无效'],
    ['starmap_management_denied', '当前身份无权管理这些智能体群'],
    ['starmap_group_not_found', '此智能体群已不存在'],
    ['owner_item_not_found', '未找到此事项'],
    ['run_not_found', '未找到此任务'],
    ['resident_agent_invalid_status', '常驻智能体状态无效'],
    ['resident_agent_not_found', '未找到此常驻智能体'],
    ['office_unavailable', '文档服务暂不可用'],
    ['invalid_package', '插件包无效'],
    ['manifest_dependency_unresolved', '插件依赖尚未满足'],
    ['owner_unavailable', '当前宿主无法运行此插件']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less retired permission route instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(410, 'Gone', { error: { code: 'use_installation_switch' } });
    expect(error.message).toContain('请改用安装开关');
    expect(error.message).not.toContain('Gone');
  });

  it('translates a message-less team refusal instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(403, 'Forbidden', { error: { code: 'team_forbidden' } });
    expect(error.message).toContain('无权访问此团队空间');
    expect(error.message).not.toContain('Forbidden');
  });
});

describe('plugin resource store error code translations', () => {
  it.each([
    ['app_store_product_managed', '此资源由系统托管'],
    ['app_store_source_drift', '发布来源已变化'],
    ['app_store_invalid', '资源安装请求无效'],
    ['app_store_installation_ambiguous', '存在多个安装记录'],
    ['app_store_selection_unsupported', '当前会话选择不受支持'],
    ['app_store_unauthenticated', '请先登录后再操作资源'],
    ['app_store_forbidden', '无权执行此资源操作'],
    ['app_store_unavailable', '资源服务暂不可用'],
    ['app_store_admission_denied', '资源未通过准入检查'],
    ['app_store_not_found', '未找到此资源、安装或计划'],
    ['app_store_version_conflict', '资源版本或计划内容已变化'],
    ['app_store_revision_conflict', '资源发布修订已变化'],
    ['app_store_version_revoked', '此资源版本已撤销'],
    ['app_store_plan_expired', '安装计划已过期'],
    ['app_store_unpublished', '此资源版本尚未发布或已下架'],
    ['app_store_host_unsupported', '当前宿主不支持此资源'],
    ['app_store_host_unavailable', '当前宿主未提供此资源能力'],
    ['app_store_target_required', '请先选择安装目标'],
    ['app_store_target_conflict', '安装目标冲突'],
    ['app_store_receipt_invalid', '安装回执无效'],
    ['app_store_cleanup_required', '有未完成的清理任务'],
    ['app_store_dependency_invalid', '资源依赖无效或存在循环'],
    ['app_store_configuration_invalid', '资源配置无效'],
    ['app_store_external_identity_mismatch', '外部身份与已选资源不一致'],
    ['app_store_idempotency_conflict', '相同请求已处理过'],
    ['app_store_operation_pending', '已有资源操作正在进行'],
    ['app_store_operation_stale', '资源操作已过期'],
    ['app_store_system_essential', '系统必需资源不能停用或卸载']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less invalid resource request instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(400, 'Bad Request', { error: { code: 'app_store_invalid' } });
    expect(error.message).toContain('资源安装请求无效');
    expect(error.message).not.toContain('Bad Request');
  });

  it('translates a message-less missing resource instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'app_store_not_found' } });
    expect(error.message).toContain('未找到此资源、安装或计划');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('plugin tool, Office and document error code translations', () => {
  it.each([
    ['plugin_tool_not_found', '未找到此插件工具'],
    ['plugin_tool_unavailable', '插件服务暂不可用'],
    ['plugin_tool_execution_failed', '插件工具执行失败'],
    ['plugin_runtime_not_active', '插件尚未启用'],
    ['plugin_runtime_unavailable', '插件运行服务暂不可用'],
    ['plugin_runtime_changed', '插件运行状态已变化'],
    ['version_conflict', '文档版本已变化'],
    ['target_missing', '未找到要操作的目标'],
    ['review_scope_denied', '超出已授权的文档范围'],
    ['unsupported_feature', '当前不支持此文档操作'],
    ['document_invalid', '文档内容或请求无效'],
    ['document_version_conflict', '文档版本已变化'],
    ['document_identity_conflict', '同一附件已有多份独立编辑文档'],
    ['document_idempotency_conflict', '相同请求的内容不一致']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less missing plugin tool instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'plugin_tool_not_found' } });
    expect(error.message).toContain('未找到此插件工具');
    expect(error.message).not.toContain('Not Found');
  });

  it('translates a message-less Office conflict instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(409, 'Conflict', { error: { code: 'version_conflict' } });
    expect(error.message).toContain('文档版本已变化');
    expect(error.message).not.toContain('Conflict');
  });

  it('translates a message-less missing Office target instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(400, 'Bad Request', { error: { code: 'target_missing' } });
    expect(error.message).toContain('未找到要操作的目标');
    expect(error.message).not.toContain('Bad Request');
  });
});

describe('session creator error code translations', () => {
  it.each([
    ['creator_already_committed', '创建内容已提交'],
    ['creator_artifact_kind_conflict', '创建产物类型不一致'],
    ['creator_artifact_limit', '创建产物数量已达上限'],
    ['creator_automatic_revision_unavailable', '当前不支持自动修改创建内容'],
    ['creator_benchmark_not_passed', '基准评测尚未通过'],
    ['creator_benchmark_unavailable', '基准评测暂不可用'],
    ['creator_cancelled', '创建已取消'],
    ['creator_candidate_changed', '候选内容已变化'],
    ['creator_capability_not_bound', '创建能力尚未绑定'],
    ['creator_capability_unavailable', '创建能力暂不可用'],
    ['creator_command_ambiguous', '存在多个待处理创建任务'],
    ['creator_command_input_changed', '创建指令内容已变化'],
    ['creator_command_mismatch', '创建指令与任务不匹配'],
    ['creator_command_unavailable', '创建指令暂不可用'],
    ['creator_confirmation_changed', '发布确认内容已变化'],
    ['creator_confirmation_expired', '发布确认已过期'],
    ['creator_creation_evidence_immutable', '创建凭据不可修改'],
    ['creator_creation_evidence_invalid', '创建凭据无效'],
    ['creator_creation_identity_invalid', '创建身份无效'],
    ['creator_decision_ambiguous', '当前有多个待确认操作'],
    ['creator_dependency_changed', '依赖内容已变化'],
    ['creator_dependency_not_published', '依赖尚未发布'],
    ['creator_dependency_order', '依赖顺序无效'],
    ['creator_domain_binding_missing', '创建类型尚未绑定'],
    ['creator_domain_kind_mismatch', '创建类型不一致'],
    ['creator_draft_changed', '草稿内容已变化'],
    ['creator_empty_result', '未生成创建结果'],
    ['creator_explicit_decision_required', '请明确确认当前操作'],
    ['creator_human_review_pending', '已保留当前结果'],
    ['creator_human_source_required', '缺少人工操作来源'],
    ['creator_id_conflict', '创建任务标识冲突'],
    ['creator_model_budget_changed', '模型调用预算已变化'],
    ['creator_model_changed', '模型已变化'],
    ['creator_model_origin_required', '缺少模型调用来源'],
    ['creator_not_found', '未找到此创建任务'],
    ['creator_not_publishable', '当前创建结果不可发布'],
    ['creator_not_resumable', '当前创建任务无法继续'],
    ['creator_not_testable', '当前创建内容不可测试'],
    ['creator_operation_failed', '创建操作未完成'],
    ['creator_optimization_no_change', '未生成新的修改方案'],
    ['creator_pending_draft_receipt', '草稿结果尚未确认'],
    ['creator_publication_receipt_invalid', '发布回执无效'],
    ['creator_publication_selection_invalid', '发布选择无效'],
    ['creator_published_artifact_changed', '已发布内容已保留'],
    ['creator_recursion_limit', '创建调用层级超出限制'],
    ['creator_request_conflict', '已有创建草稿'],
    ['creator_request_key_invalid', '创建请求标识无效'],
    ['creator_test_evidence_invalid', '测试凭据无效'],
    ['creator_tests_required', '请先完成测试'],
    ['creator_unauthorized', '当前账号或工作身份不可用'],
    ['creator_version_conflict', '创建内容版本已变化']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less missing creation instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'creator_not_found' } });
    expect(error.message).toContain('未找到此创建任务');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('automation, notification and memory error code translations', () => {
  it.each([
    ['automation_agent_required', '启用前请选择智能体或插件方案'],
    ['automation_agent_unavailable', '执行智能体不可用'],
    ['automation_definition_conflict', '任务已更新，请重新核对'],
    ['automation_delivery_conflict', '自动化设置无效'],
    ['automation_idempotency_conflict', '同名请求已在处理中'],
    ['automation_research_consent_required', '请先确认具体研究来源'],
    ['automation_research_scope_changed', '研究来源或工具范围已变化'],
    ['automation_resource_conflict', '同一插件每次只能使用一个方案'],
    ['automation_resource_unavailable', '插件方案不可用'],
    ['automation_schedule_exhausted', '执行时间已过，请设置新的时间'],
    ['automation_source_unavailable', '变更来源不可用'],
    ['automation_target_conflict', '请选择插件方案或已发布的智能体'],
    ['automation_task_not_found', '未找到此自动化任务'],
    ['automation_unavailable', '自动化服务暂不可用'],
    ['automation_write_key_required', '缺少写入标识'],
    ['project_not_accessible', '所属项目不可用'],
    ['notification_invalid', '通知请求无效'],
    ['notification_not_found', '未找到此通知'],
    ['notification_unavailable', '通知服务暂不可用'],
    ['push_unavailable', '推送服务暂不可用'],
    ['memory_conflict', '记忆已发生变化'],
    ['memory_deleted', '这条记忆已删除'],
    ['memory_denied', '当前没有此范围的权限'],
    ['memory_duplicate', '已有相同的记忆条目'],
    ['memory_invalid', '请检查记忆内容'],
    ['memory_unavailable', '记忆插件已停用或暂不可用'],
    ['console_graph_unavailable', '无法从控制台读取全图'],
    ['conversion_collaboration_unbound', '尚未关联用于提炼技能的会话'],
    ['conversion_execution_failed', '生成未完成，已保留本次需求和执行记录'],
    ['conversion_experience_changed', '来源事项或记忆已变化'],
    ['conversion_experience_invalid', '请先核对事项经验'],
    ['conversion_experience_not_accepted', '事项尚未验收'],
    ['conversion_experience_too_large', '经验材料过长'],
    ['conversion_experience_unavailable', '事项经验暂不可读取'],
    ['conversion_idempotency_conflict', '转化幂等键已绑定其他请求'],
    ['conversion_idempotency_key_invalid', '转化幂等键无效'],
    ['conversion_job_not_found', '转化任务不存在'],
    ['conversion_job_write', '无法保存转化任务'],
    ['conversion_product_unavailable', '生成结果未形成可核对的草稿'],
    ['conversion_prompt_invalid', '转化提示词不能为空'],
    ['conversion_request_invalid', '转化请求无效'],
    ['conversion_route_drift', '建设路由与精确 Binding 不一致'],
    ['conversion_runtime_unbound', '转化运行时权限服务暂不可用'],
    ['conversion_source_invalid', '请选择可读取的来源资料'],
    ['conversion_source_too_large', '来源资料过长'],
    ['conversion_source_unavailable', '来源资料暂不可读取'],
    ['conversion_start_failed', '暂时无法开始生成'],
    ['conversion_target_kind_invalid', '转化目标必须是智能体、技能、插件或工作流'],
    ['conversion_unavailable', '转化服务暂不可用'],
    ['workspace_session_unbound', '没有可启动的建设智能体'],
    ['creation_unavailable', '创作插件当前不可用'],
    ['session_entry_unavailable', '会话执行暂不可用'],
    ['runtime_conversation_unavailable', '当前智能体无法打开会话'],
    ['invalid_context', '账号上下文无效'],
    ['document_unavailable', '文档服务暂不可用'],
    ['skill_version_exists', '此技能版本已存在'],
    ['archive_version_exists', '此插件版本已存在']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less missing automation task instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'automation_task_not_found' } });
    expect(error.message).toContain('未找到此自动化任务');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('connection and repository error code translations', () => {
  it.each([
    ['connector_not_found', '连接不存在或不属于当前账号'],
    ['connector_unauthorized', '连接账号授权不可用'],
    ['connector_revoked', '连接已断开，请重新连接账号'],
    ['connector_expired', '连接凭据已过期'],
    ['connector_scope_insufficient', '此连接未授权所需操作'],
    ['connector_invalid_input', '连接请求参数无效'],
    ['connector_unavailable', '连接服务暂不可用'],
    ['connector_connection_required', '请先连接此服务的账号'],
    ['connector_account_selection_required', '请选择要使用的已连接账号'],
    ['connector_operation_updated', '操作已更新，请重新发起'],
    ['connector_unknown', '连接器或操作暂不可用'],
    ['connector_effect_unknown', '操作可能已经执行，但结果尚未确认'],
    ['connector_timeout', '连接操作超时'],
    ['connector_canceled', '连接操作已停止'],
    ['connector_invocation_failed', '外部服务请求失败'],
    ['connector_connection_failed', '连接服务暂时不可用'],
    ['connection_required', '该操作需要先连接账号'],
    ['connection_forbidden', '当前连接不可用或不属于当前账号'],
    ['connection_reauth', '连接需要重新授权'],
    ['connection_scope', '该连接未授权此操作'],
    ['connection_expired', '连接授权已过期'],
    ['operation_unknown', '连接器没有此操作'],
    ['host_unsupported', '当前宿主不支持此连接器'],
    ['provider_missing', '账号提供方暂不可用'],
    ['authorization_refused', '此操作未获授权'],
    ['authorization_offline', '授权服务暂不可用'],
    ['connection_not_found', '连接不存在'],
    ['connection_conflict', '连接状态已变化'],
    ['attempt_not_found', '授权尝试不存在或已结束'],
    ['attempt_not_pending', '授权尝试已结束或已变更'],
    ['attempt_busy', '授权正在处理'],
    ['attempt_forbidden', '无权访问该授权尝试'],
    ['app_not_found', '应用不存在'],
    ['app_choice_required', '请选择要使用的应用'],
    ['app_product_trusted_only', '此应用为系统受信配置'],
    ['app_personal_owner_unsupported', '当前主体无法登记个人应用'],
    ['app_type_unsupported', '此提供方不支持该应用类型'],
    ['app_confidential_unsupported', '当前宿主不支持机密客户端应用'],
    ['app_secret_required', '请填写客户端秘密'],
    ['app_secret_write_failed', '客户端秘密保存失败'],
    ['provider_unknown', '提供方不存在或不可用'],
    ['principal_unsupported', '当前主体不能执行此操作'],
    ['principal_mismatch', '主体与归属范围不一致'],
    ['auth_method_unavailable', '当前没有可用的认证方式'],
    ['method_gone', '认证方式已停用或授权服务已停止'],
    ['begin_failed', '无法开始授权'],
    ['account_info_failed', '读取外部账号信息失败'],
    ['auth_internal', '授权服务内部错误'],
    ['management_unavailable', '连接管理暂不可用'],
    ['authorization_step_up', '此操作需要先完成再次认证'],
    ['auth_engine_unavailable', '授权服务暂不可用'],
    ['connections_unavailable', '连接服务暂不可用'],
    ['migration_unavailable', '连接迁移暂不可用'],
    ['remote_face_unavailable', '当前宿主未启用远端连接'],
    ['state_missing', '授权回调缺少状态参数'],
    ['egress_request_failed', '无法连接授权服务'],
    ['egress_audit_failed', '授权审计暂不可用'],
    ['authorization_egress_refused', '出站策略拒绝了授权请求'],
    ['repository_token_invalid', '访问令牌已失效'],
    ['repository_rate_limited', '仓库服务的请求额度已用完'],
    ['repository_access_denied', '访问令牌没有此操作的权限'],
    ['repository_not_found', '仓库不存在，或此连接无权访问'],
    ['repository_redirect_refused', '仓库地址已重定向'],
    ['repository_unavailable', '仓库服务暂时不可用'],
    ['repository_invalid_response', '仓库服务返回了无法识别的数据'],
    ['repository_integration_paused', '合入尚未完成'],
    ['repository_integration_unconfirmed', '合入结果尚未确认'],
    ['repository_submission_rejected', '提交未创建'],
    ['repository_submission_unconfirmed', '提交结果尚未确认'],
    ['repository_identity_invalid', '连接归属与当前宿主不一致'],
    ['repository_command_changed', '这次提交的内容已变化'],
    ['repository_recovery_changed', '恢复请求已变化'],
    ['repository_recovery_busy', '恢复任务正在处理'],
    ['repository_clone_unavailable', '暂时无法确认克隆状态'],
    ['repository_clone_failed', '仓库克隆失败'],
    ['repository_clone_invalid', '请检查仓库、名称和保存位置'],
    ['repository_installation_required', '请先在 GitHub 为此应用选择仓库'],
    ['repository_invalid_input', '仓库请求参数不合法'],
    ['repository_invalid_token', '请输入有效的访问令牌'],
    ['repository_account_mismatch', '授权账号与原连接不一致'],
    ['repository_review_changed', '仓库或提交已变化'],
    ['repository_invalid_credential', '此连接不能用于当前仓库服务'],
    ['repository_dns_failed', '仓库服务的域名未解析到可用的公网地址'],
    ['repository_push_failed', '仓库推送服务不可用'],
    ['repository_canceled', '仓库请求已取消']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less missing repository instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'repository_not_found' } });
    expect(error.message).toContain('仓库不存在');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('project error code translations', () => {
  it.each([
    ['project_denied', '没有权限访问此项目'],
    ['project_conflict', '项目内容已变化'],
    ['project_busy', '项目正在处理其他操作'],
    ['project_unavailable', '项目暂不可用'],
    ['project_environment_invalid', '项目依赖环境无效'],
    ['project_archived', '项目已归档'],
    ['project_file_invalid_path', '文件路径无效'],
    ['project_file_not_found', '文件或文件夹不存在'],
    ['project_file_exists', '目标位置已存在同名文件或文件夹'],
    ['project_file_version_conflict', '文件已变化，请刷新后重试'],
    ['project_file_edit_no_match', '未找到要替换的内容'],
    ['project_file_edit_ambiguous', '要替换的内容出现多次'],
    ['project_file_too_large', '文件超过大小上限'],
    ['project_file_quota', '项目文件数量或大小超过上限'],
    ['project_workspace_unavailable', '项目执行环境尚未配置'],
    ['project_files_unavailable', '项目文件暂时不可读取'],
    ['project_git_invalid_paths', '需要显式路径'],
    ['project_invalid', '请检查请求内容'],
    ['project_sandbox_unavailable', '项目沙箱不可用']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates a message-less missing project file instead of the HTTP label', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(404, 'Not Found', { error: { code: 'project_file_not_found' } });
    expect(error.message).toContain('文件或文件夹不存在');
    expect(error.message).not.toContain('Not Found');
  });
});

describe('skill optimization error code translations', () => {
  it.each([
    ['ako_actor_invalid', '缺少有效的账号身份'],
    ['ako_base_invalid', '基础技能版本无效或已变化'],
    ['ako_candidate_invalid', '候选修改内容无效'],
    ['ako_candidate_not_found', '未找到候选修改'],
    ['ako_forbidden', '没有管理此技能的权限'],
    ['ako_integrity_error', '技能优化数据校验失败'],
    ['ako_model_invalid', '模型标识无效或不可用'],
    ['ako_model_unavailable', '授权模型目录暂不可用'],
    ['ako_output_invalid', '模型返回内容无效或过大'],
    ['ako_proposal_invalid', '优化器未返回有效的修改建议'],
    ['ako_proposer_unavailable', '尚未配置优化器'],
    ['ako_report_ineligible', '评测未通过升级条件'],
    ['ako_report_not_found', '未找到评测报告'],
    ['ako_rounds_invalid', '优化轮次或评测次数超出限制'],
    ['ako_skill_not_pinned', '技能版本不在本次会话运行中'],
    ['ako_suite_invalid', '评测套件无效'],
    ['ako_suite_not_found', '未找到评测套件'],
    ['ako_trial_canceled', '模型调用已中断'],
    ['ako_upgrade_conflict', '升级状态已变化'],
    ['ako_upgrade_forbidden', '没有权限处理此技能升级'],
    ['ako_upgrade_invalid', '技能升级请求无效'],
    ['ako_upgrade_not_found', '未找到此技能升级请求'],
    ['ako_asset_writer_unavailable', '技能资产写入暂不可用'],
    ['skill_upgrade_conflict', '技能升级未完成']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('session, genui, peer and community error code translations', () => {
  it.each([
    ['agent_authoring_forbidden', '智能体管理权限'],
    ['agent_draft_advice_only', '仅生成草稿建议'],
    ['agent_draft_changed', '草稿已更新'],
    ['agent_draft_shape_unavailable', '在编辑器中逐步修改'],
    ['agent_draft_target_mismatch', '写回目标'],
    ['session_busy', '仍有任务或待处理输入'],
    ['session_command_unavailable', '压缩指令已停用或不可用'],
    ['session_compaction_history_too_large', '超过一次压缩可处理的上限'],
    ['session_maintenance_source_denied', '验证全部历史工具结果的读取权限'],
    ['compaction_failed', '模型未能完成压缩'],
    ['operation_unavailable', '当前无法处理这项操作'],
    ['session_application_principal_required', '会话权限主体缺失'],
    ['session_creation_conflict', '会话创建请求已变化'],
    ['action_rejected', '该动作未被准入'],
    ['surface_not_found', '界面不存在'],
    ['data_revision_conflict', '界面数据已更新'],
    ['snapshot_unavailable', '暂时无法读取所选文件版本'],
    ['search_invalid', '搜索条件无效'],
    ['search_unavailable', '搜索服务暂不可用'],
    ['resource_denied', '没有此资源的权限'],
    ['resource_not_authorized', '已不可用或未获授权'],
    ['resource_digest_mismatch', '资源版本已变化'],
    ['login_host_unavailable', '默认登录主机'],
    ['login_counter_unavailable', '清除成员的登录错误计数'],
    ['peer_request_invalid', '设备会话请求无效'],
    ['peer_request_too_large', '请求过大'],
    ['peer_range_invalid', '分块超出文件范围'],
    ['peer_resource_too_large', '超过移动预览的大小限制'],
    ['peer_vault_unavailable', '本机密钥库不可用'],
    ['peer_operation_unavailable', '当前设备不支持此操作'],
    ['peer_resource_denied', '此操作未获授权'],
    ['peer_read_changed', '远端内容已变化'],
    ['peer_response_too_large', '超过设备的读取上限'],
    ['community_identity_untrusted', '尚未信任当前 KeeCo 身份'],
    ['community_model_hub_unavailable', '社区模型目录暂时不可用'],
    ['community_unavailable', '灵玑社区暂不可用']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['peer_range_invalid', 416, 'Range Not Satisfiable', '分块超出文件范围'],
    ['peer_resource_too_large', 413, 'Payload Too Large', '超过移动预览的大小限制'],
    ['resource_digest_mismatch', 409, 'Conflict', '资源版本已变化']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('session, identity and management error code translations', () => {
  it.each([
    ['account_id_unavailable', '无法读取成员的统一账号 ID'],
    ['account_provider_unavailable', '该登录方式尚未接入账号认证'],
    ['account_resource_unavailable', '账号使用身份暂不可用'],
    ['credential_owner_required', '统一账号密码由账号本人管理'],
    ['credential_delivery_unavailable', '没有可交付的成员临时密码'],
    ['member_invitation_required', '企业成员请通过邀请码或目录同步加入'],
    ['member_state_changed', '成员不存在或状态已变更'],
    ['member_not_found', '成员不存在'],
    ['enterprise_access_retired', '企业资源权限由管理员分配'],
    ['external_agent_setup_failed', '操作未完成'],
    ['grant_exists', '此智能体已有授权'],
    ['invalid_grant', '请确认授权范围和企业成员'],
    ['execution_changed', '任务状态已变化'],
    ['execution_not_found', '未找到此任务'],
    ['fork_not_found', '分支不存在'],
    ['fork_origin_not_found', '该会话不是分支'],
    ['not_a_fork_of_this_session', '该会话不是此来源的分支'],
    ['reply_not_found', '回复不存在或无权访问'],
    ['resident_agent_unavailable', '常驻智能体暂时不可用'],
    ['resident_session_protected', '常驻智能体的主会话'],
    ['node_not_found', '该账号下没有此节点'],
    ['node_revoke_conflict', '撤销未生效'],
    ['workflow_catalog_query_invalid', '工作流目录分页参数无效'],
    ['plugin_configuration_unavailable', '配置存储或加密服务不可用'],
    ['plugin_control_unsettled', '操作未确认，请刷新状态后重试'],
    ['plugin_management_denied', '当前身份没有此宿主的插件管理权限'],
    ['plugin_read_denied', '需要当前企业的插件读取权限'],
    ['personal_space_exists', '个人空间已存在'],
    ['personal_provision_unavailable', '账号服务暂不可用'],
    ['source_identity_changed', '账号身份已变化'],
    ['control_conflict', '该请求已变化，请刷新后重试'],
    ['cursor_invalid', '会话列表已变化，请刷新后重试'],
    ['queue_capacity_exceeded', '待处理输入已达资源上限'],
    ['execution_service_conflict', '此会话仍有其他服务负责的任务'],
    ['debug_quota_exceeded', '调试任务并发已达上限'],
    ['goal_state_changed', '目标状态、授权或有效期已变化'],
    ['session_not_writable', '会话不可写入'],
    ['last_owner', '最后一个所有者'],
    ['submission_conflict', '同一提交凭据已受理过不同内容'],
    ['submission_not_found', '该提交凭据不存在'],
    ['draft_expired', '提交凭据不存在或已过期'],
    ['target_settled', '目标运行已结束'],
    ['plan_review_invalid', '请在同一会话中以执行方式确认方案'],
    ['plan_review_stale', '方案或会话已变化'],
    ['invalid_discussion', '参与方发言需要已打开的共同会话'],
    ['invalid_discussion_review', '请选择一条成员发言和一个智能体'],
    ['discussion_audience_changed', '参与方已变'],
    ['discussion_reference_changed', '原发言无法引用或已有更正'],
    ['discussion_review_origin_required', '请从受托核对的原发言重新委托'],
    ['discussion_review_unavailable', '当前宿主无法核验这条发言的执行权限'],
    ['document_context_unsupported', '文档修改引用请作为下一轮发送'],
    ['model_budget_unsupported', '只能为新发起的原生任务设置模型预算'],
    ['session_command_argument_required', '请在命令后写下要处理的内容'],
    ['session_command_client_required', '此命令需要在输入框中发送才能执行'],
    ['session_command_incompatible_selection', '目标请使用原生助手或智能体'],
    ['steer_annotations_invalid', '目标标注格式不正确'],
    ['steer_content_invalid', '运行中补充内容需要文本或目标标注'],
    ['steer_execution_options_unsupported', '更改执行选项的内容请作为下一轮发送'],
    ['steer_requires_next_turn', '请保留在队列中处理'],
    ['goal_launch_failed', '任务内容已保存，但目标没有启动'],
    ['goal_launch_refused', '会话已暂停，请先继续会话再设置目标'],
    ['invalid_title', '标题不能为空'],
    ['compaction_unavailable', '模型压缩服务暂不可用'],
    ['genui_invalid_protocol', '协议不可用或参数不符合协议'],
    ['interaction_unavailable', '交互服务暂时不可用'],
    ['model_assets_managed_in_community', '统一模型资产已迁移至社区 Model Hub'],
    ['manifest_not_found', '交付清单不存在'],
    ['no_channel', '该交付目标尚无已接入的真实通道'],
    ['not_approved', '清单尚未获批，不能执行'],
    ['gateway_key_transfer_unavailable', '二维码已失效'],
    ['invalid_key_scopes', '请填写名称、至少一个模型和有效期'],
    ['audit_query_invalid', '审计查询条件无效'],
    ['audit_unavailable', '审计记录暂不可用'],
    ['corp_id_required', '企业标识不能为空'],
    ['device_blocked', '此设备已被禁止访问'],
    ['highlight_invalid', '请检查重点内容'],
    ['intent_invalid', '请检查建议内容'],
    ['invalid_alias', '历史入口不合法'],
    ['invalid_management_request', '请选择有效的管理范围'],
    ['invalid_management_tab', '管理请求无效'],
    ['invalid_preview_cursor', '预览游标无效'],
    ['invalid_session_filter', '一次最多查询 200 个会话'],
    ['management_denied', '管理权限'],
    ['management_scope_mismatch', '管理范围'],
    ['invalid_console_installation', '请选择有效的管理范围和安装操作'],
    ['connected_model_inference_budget_exhausted', '推理次数已达上限'],
    ['tenant_not_eligible', '个人或平台空间']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['personal_space_exists', 409, 'Conflict', '个人空间已存在'],
    ['source_identity_changed', 403, 'Forbidden', '账号身份已变化'],
    ['submission_not_found', 404, 'Not Found', '该提交凭据不存在'],
    ['connected_model_inference_budget_exhausted', 429, 'Too Many Requests', '推理次数已达上限']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('workflow runtime error code translations', () => {
  it.each([
    ['debug_history_unavailable', '调试历史服务不可用'],
    ['graph_deadline', '执行超时'],
    ['graph_receipt_invalid', '工作流结果无法确认'],
    ['graph_state_invalid', '工作流状态无效'],
    ['graph_context_unavailable', '工作流上下文暂不可用'],
    ['graph_steer_context_unavailable', '补充内容未保留'],
    ['graph_tool_not_allowed', '未声明此工具操作'],
    ['binding_version_revoked', '插件版本已撤销'],
    ['publication_not_found', '发布版本不存在'],
    ['publication_not_approved', '发布版本尚未获批'],
    ['plugin_operation_canceled', '操作已停止'],
    ['execution_target_unavailable', '执行目标不可用'],
    ['workflow_authorization_refused', '授权校验未通过'],
    ['workflow_storage_unavailable', '工作流存储暂不可用'],
    ['workflow_task_canceled', '子任务已停止'],
    ['workflow_task_failed', '子任务执行失败']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('agenda, collaboration and platform error code translations', () => {
  it.each([
    ['agenda_command_conflict', '原请求已创建日程'],
    ['agenda_meeting_launch_unconfirmed', '会议打开结果尚未确认'],
    ['agenda_write_conflict', '日程或来源已变化'],
    ['agenda_write_unconfirmed', '日程操作结果尚未确认'],
    ['collaboration_input_invalid', '追加消息参数无效'],
    ['collaboration_runtime_cancelled', '已停止等待任务运行结果'],
    ['collaboration_runtime_reconnecting', '会话更新连接已断开'],
    ['collaboration_runtime_send_interrupted', '任务请求结果尚未确认'],
    ['collaboration_runtime_timeout', '任务运行请求超时'],
    ['collaboration_subscription_unavailable', '会话实时更新暂不可用'],
    ['connector_registry_conflict', '连接器标识已注册'],
    ['context_policy_unavailable', '记忆预览暂不可用'],
    ['data_plugin_unavailable', '数据插件当前不可用'],
    ['data_source_unavailable', '资料已移除或发生变化'],
    ['duplicate_node', '该节点已是生效企业设备'],
    ['local_owner_inactive', '本机所有者当前不可用'],
    ['local_session_unavailable', '本机访问会话不可用'],
    ['matter_retired', '事项已保留为只读历史'],
    ['mobile_native_unavailable', '此功能暂不支持在手机上使用'],
    ['model_not_configured', '尚未连接可用模型'],
    ['not_queued', '消息已开始处理'],
    ['office_key_required', '请重新打开文件后重试'],
    ['office_read_only', '手机端只支持阅读'],
    ['permission_escalation', '子任务权限不能超过委托者权限'],
    ['plugin_unavailable', '插件暂不可用'],
    ['policy_changed', '会话权限已变化'],
    ['request_timeout', '读取超时'],
    ['unsupported_major', '协议主版本不兼容'],
    ['user_abandoned', '用户放弃了等待中的委托'],
    ['whiteboard_lifecycle_unavailable', '白板插件暂不可用']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['request_timeout', 408, 'Request Timeout', '读取超时'],
    ['local_session_unavailable', 401, 'Unauthorized', '本机访问会话不可用'],
    ['duplicate_node', 409, 'Conflict', '该节点已是生效企业设备'],
    ['matter_retired', 410, 'Gone', '事项已保留为只读历史'],
    ['office_read_only', 403, 'Forbidden', '手机端只支持阅读'],
    ['agenda_write_conflict', 409, 'Conflict', '日程或来源已变化'],
    ['unsupported_major', 400, 'Bad Request', '协议主版本不兼容']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('mobile, session management and workflow operation error code translations', () => {
  it.each([
    ['app_host_speech_unavailable', '尚未选择音色'],
    ['app_host_speech_unverified', '语音模型和音色还没有验证'],
    ['asr_request_invalid', '语音配置格式无效'],
    ['authoring_assist_output_invalid', 'AI 生成结果未通过校验'],
    ['business_operation_confirmation_required', '尚未发送'],
    ['business_operation_invalid', '操作目标缺失或与批准时不一致'],
    ['child_failed', '子任务失败'],
    ['context_predispatch_refused', '上下文校验未通过'],
    ['device_authorization_not_completed', '授权响应无效'],
    ['duplicate_ref', '该 ref 已有生效端点'],
    ['execution_unavailable', '执行服务暂不可用'],
    ['feishu_registration_unavailable', '无法保管飞书应用凭据'],
    ['file_access_revoked', '文件访问权限已变更'],
    ['gateway_key_transfer_expired', '二维码已失效'],
    ['gateway_key_transfer_failed', '无法从网关导入 API Key'],
    ['handback_observation_failed', '网页暂时无法读取'],
    ['interaction_response_requires_owner', '请在对应问题中提交回答'],
    ['invalid_authorization', '授权码格式无效'],
    ['invalid_permission_activity_request', '权限记录查询无效'],
    ['lifecycle_invalid', '当前会话状态不允许此操作'],
    ['memory_call_changed', '记忆记录已变化'],
    ['memory_call_denied', '没有权限读取'],
    ['memory_call_invalid', '记忆记录无效'],
    ['memory_call_unavailable', '无法读取本次记忆记录'],
    ['model_check_unavailable', '模型检查暂不可用'],
    ['negotiation_pending', '能力协商等待授权层接线'],
    ['peer_local_auth_required', '请重新打开本机应用'],
    ['peer_service_unavailable', '设备连接不可用'],
    ['permission_activity_unavailable', '暂时无法读取权限记录'],
    ['personal_input_invalid', '请输入有效的内容'],
    ['plugin_request_failed', '插件未能完成这次请求'],
    ['prior_effect_unconfirmed', '此前的操作结果尚未确认'],
    ['project_application_unavailable', '项目权限服务不可用'],
    ['remote_outcome_unknown', '本端已停止等待'],
    ['revision_conflict', '会话已被其他修改更新'],
    ['same_origin_required', '需要有效应用来源'],
    ['search_access_revoked', '搜索权限已变更'],
    ['todo_invalid', '请输入有效的待办内容']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['lifecycle_invalid', 409, 'Conflict', '当前会话状态不允许此操作'],
    ['memory_call_unavailable', 503, 'Service Unavailable', '无法读取本次记忆记录'],
    ['gateway_key_transfer_expired', 410, 'Gone', '二维码已失效'],
    ['invalid_authorization', 400, 'Bad Request', '授权码格式无效'],
    ['file_access_revoked', 403, 'Forbidden', '文件访问权限已变更'],
    ['handback_observation_failed', 503, 'Service Unavailable', '网页暂时无法读取'],
    ['same_origin_required', 403, 'Forbidden', '需要有效应用来源']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('authority, connection and highlight error code translations', () => {
  it.each([
    ['approval_changed', '任务状态已变化'],
    ['authority_cache_expired', '离线授权缓存已过期'],
    ['authority_on_behalf_of_unknown', '代操作成员不存在或未启用'],
    ['authority_subject_inactive', '授权主体当前不可用'],
    ['authority_subject_unknown', '无法解析授权主体'],
    ['authority_tenant_inactive', '企业空间当前不可用'],
    ['authority_workspace_out_of_scope', '工作空间不在服务账号授权范围内'],
    ['connection_not_completed', '连接未完成'],
    ['context_capacity_exceeded', '超出模型上下文容量'],
    ['device_unavailable', '手机操作不可用'],
    ['highlight_conflict', '重点已发生变化'],
    ['highlight_denied', '当前没有此范围的权限'],
    ['highlight_not_found', '这条重点不存在或不可见'],
    ['memory_history_version_missing', '此版本已不可用'],
    ['native_project_directory_required', '授权访问原项目目录'],
    ['peer_response_invalid', '设备响应无效'],
    ['provider_timeout', '模型服务响应超时'],
    ['revocation_proof_unavailable', '设备凭据不可用'],
    ['workflow_admission_unavailable', '工作流任务暂无法提交'],
    ['workflow_cancellation_unavailable', '工作流任务暂无法停止'],
    ['workflow_reconciliation_unavailable', '工作流任务状态暂无法核对']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['approval_changed', 409, 'Conflict', '任务状态已变化'],
    ['authority_subject_unknown', 403, 'Forbidden', '无法解析授权主体'],
    ['context_capacity_exceeded', 413, 'Payload Too Large', '超出模型上下文容量'],
    ['highlight_conflict', 409, 'Conflict', '重点已发生变化'],
    ['memory_history_version_missing', 404, 'Not Found', '此版本已不可用'],
    ['peer_response_invalid', 502, 'Bad Gateway', '设备响应无效'],
    ['workflow_admission_unavailable', 503, 'Service Unavailable', '工作流任务暂无法提交']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('gateway, model policy and video task error code translations', () => {
  it.each([
    ['quota_exceeded', '请求频率或模型供应商预算已达上限'],
    ['billing_dispatch_expired', '请求在发出前已过期'],
    ['model_protocol_mismatch', '所选模型不支持当前 API 协议'],
    ['model_route_unavailable', '所选模型当前没有可用的供应商路由'],
    ['provider_budget_operation_unverifiable', '此操作无法核验模型容量'],
    ['provider_budget_pricing_unavailable', '暂时无法获取已核验的模型价格'],
    ['provider_http_error', '模型服务拒绝了本次请求'],
    ['provider_adapter_busy', '模型适配器正忙'],
    ['provider_adapter_unavailable', '此主机无法运行模型适配器'],
    ['provider_request_too_large', '超出模型适配器的输入上限'],
    ['provider_unsupported_protocol', '模型服务不支持当前协议'],
    ['provider_invalid_response', '模型服务返回了无效响应'],
    ['provider_unreachable', '无法连接上游模型服务'],
    ['model_revision_drift', '模型路由策略已变化'],
    ['model_dlp_transport_unsupported', '当前音频或媒体通道尚不能完成该检查'],
    ['model_dlp_input_denied', '本次输入未通过所用模型资源的内容检查'],
    ['model_dlp_output_denied', '模型响应未通过内容检查'],
    ['model_dlp_policy_unavailable', '无法读取所用模型资源的内容规则'],
    ['gateway_auth_missing', '缺少网关 API Key'],
    ['gateway_auth_invalid', '网关 API Key 无效或已被拒绝'],
    ['gateway_quota_exceeded', '网关 API Key 的请求额度已用完'],
    ['client_mtls_required', '要求双向 TLS 客户端证书'],
    ['body_too_large', '请求内容超出网关大小限制'],
    ['tools_forbidden', '禁止在请求中使用工具'],
    ['personal_space_busy', '个人空间仍有进行中的任务或上传'],
    ['account_closure_pending', '账号注销需要先结清其他成员身份与所有权'],
    ['account_closure_blocked', '账号注销前需要完成所有权交接'],
    ['video_idempotency_key_required', '视频请求缺少有效的幂等键'],
    ['video_response_too_large', '视频服务返回的响应过大'],
    ['video_result_type_invalid', '视频生成返回的文件类型无效'],
    ['video_result_too_large', '视频生成返回的文件过大'],
    ['video_result_empty', '视频生成返回的文件为空'],
    ['video_result_unavailable', '视频结果暂不可用'],
    ['video_artifact_owner_mismatch', '视频产物不属于当前账号或任务'],
    ['video_lease_lost', '视频任务租约已失效'],
    ['video_cancelled', '视频任务已取消'],
    ['video_key_authority_unavailable', '视频任务凭据校验暂不可用'],
    ['video_invalid_response', '视频服务返回了无效响应']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['model_route_unavailable', 503, 'Service Unavailable', '所选模型当前没有可用的供应商路由'],
    ['provider_http_error', 502, 'Bad Gateway', '模型服务拒绝了本次请求'],
    ['provider_unreachable', 502, 'Bad Gateway', '无法连接上游模型服务'],
    ['gateway_auth_missing', 401, 'Unauthorized', '缺少网关 API Key'],
    ['body_too_large', 413, 'Payload Too Large', '请求内容超出网关大小限制'],
    ['personal_space_busy', 409, 'Conflict', '个人空间仍有进行中的任务或上传'],
    ['video_lease_lost', 409, 'Conflict', '视频任务租约已失效']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('tag, branding, artifact and provider error code translations', () => {
  it.each([
    ['invalid_tag_input', '标签输入内容无效'],
    ['platform_catalog_permission_required', '需要平台目录管理权限'],
    ['tags_permission_unavailable', '无法校验标签权限'],
    ['tag_not_found', '标签不存在'],
    ['tags_unavailable', '标签服务暂不可用'],
    ['branding_forbidden', '管理网站外观的权限'],
    ['branding_profile_invalid', '网站外观设置不符合要求'],
    ['branding_asset_slot_invalid', '品牌图片位置无效'],
    ['branding_asset_too_large', '超过该位置的体积上限'],
    ['branding_upload_rate_limited', '上传过于频繁'],
    ['branding_asset_not_found', '品牌图片不存在'],
    ['branding_profile_not_found', '网站外观配置不存在'],
    ['branding_host_unavailable', '站点不存在'],
    ['branding_unavailable', '网站外观服务暂不可用'],
    ['skill_read_canceled', '读取技能内容已取消'],
    ['skill_read_timeout', '读取技能内容超时'],
    ['community_authorization_required', '通过灵玑社区授权'],
    ['community_not_connected', '启用灵玑社区并关联账号'],
    ['artifact_gone', '文件已不可用'],
    ['artifact_digest_mismatch', '文件内容校验不一致'],
    ['artifact_write_failed', '文件写入失败'],
    ['artifact_metadata_commit_failed', '文件记录保存失败'],
    ['terminal_request_refused', '终端操作未完成'],
    ['model_native_protocol_missing', '未配置原生协议'],
    ['outbound_target_refused', '目标设备拒绝'],
    ['outbound_target_unreachable', '无法连接目标设备'],
    ['outbound_pairing_protocol_invalid', '配对响应不符合协议要求'],
    ['outbound_enrollment_scope_unsupported', '仅支持通过配对注册'],
    ['project_folder_unavailable', '在项目中关联可用的文件夹'],
    ['project_directory_missing', '目录已移动或删除'],
    ['project_directory_inaccessible', '无法读取这个目录'],
    ['project_directory_denied', '不能作为项目目录'],
    ['native_session_directory_unavailable', '未找到此会话的原项目目录'],
    ['project_grant_expired', '本次确认已过期'],
    ['project_directory_changed', '目录已发生变化'],
    ['project_grant_unavailable', '目录授权已失效'],
    ['project_access_unavailable', '暂时无法读取目录授权'],
    ['provider_authentication_failed', '模型服务认证失败'],
    ['provider_permission_denied', '无权调用此模型'],
    ['provider_rate_limited', '模型服务限制了本次请求'],
    ['provider_service_unavailable', '模型服务暂时不可用'],
    ['provider_quota_exceeded', '模型服务额度不足'],
    ['provider_context_exceeded', '超出模型的上下文容量'],
    ['provider_subscription_invalid', '订阅或额度不可用'],
    ['provider_redirect', '返回了重定向'],
    ['provider_response_too_large', '响应过大'],
    ['provider_invalid_tool_history', '工具调用历史无效'],
    ['provider_empty_completion', '没有返回回复或工具调用'],
    ['provider_stream_interrupted', '在完成前中断'],
    ['provider_truncated', '达到长度上限'],
    ['provider_refused', '模型拒绝了这次请求'],
    ['provider_cancelled', '模型调用已取消'],
    ['provider_native_required', '需要原生协议调用'],
    ['provider_output_limit_exceeded', '输出长度超过模型服务允许的上限'],
    ['provider_output_capacity_unknown', '无法确认模型服务的最大输出容量']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['tag_not_found', 404, 'Not Found', '标签不存在'],
    ['branding_asset_too_large', 413, 'Payload Too Large', '超过该位置的体积上限'],
    ['artifact_gone', 410, 'Gone', '文件已不可用'],
    ['outbound_target_refused', 502, 'Bad Gateway', '目标设备拒绝'],
    ['provider_authentication_failed', 401, 'Unauthorized', '模型服务认证失败'],
    ['provider_rate_limited', 429, 'Too Many Requests', '模型服务限制了本次请求'],
    ['terminal_request_refused', 403, 'Forbidden', '终端操作未完成']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('mobile transport, plugin lifecycle and session error code translations', () => {
  it.each([
    ['mobile_native_runtime_not_ready', '手机运行服务暂不可用'],
    ['mobile_native_transport_failed', '暂时无法完成操作'],
    ['mobile_session_prepare_failed', '未能连接本机服务'],
    ['mobile_session_input_invalid', '请检查消息内容和所选项'],
    ['mobile_session_input_too_large', '消息过长，请分段发送'],
    ['control_unavailable', '暂时无法读取或更新'],
    ['personal_native_unavailable', '本机应用暂不可用'],
    ['plugin_operation_unavailable', '当前设备尚不支持此插件操作'],
    ['cas_conflict', '安装状态已变化'],
    ['invalid_self_gateway_path', '会话级 MaaS 网关路径'],
    ['method_not_allowed', '请求方法不受支持'],
    ['event_identity_conflict', '会话事件身份冲突'],
    ['goal_not_found', '目标不存在'],
    ['goal_revision_conflict', '目标已更新'],
    ['question_not_found', '问题不存在'],
    ['run_not_bound', '运行任务未绑定'],
    ['run_already_bound', '已绑定到其他会话'],
    ['fork_identity_conflict', '分支凭据冲突'],
    ['delegation_identity_conflict', '委托凭据已用于其他内容'],
    ['question_identity_conflict', '同一问题凭据不能提交不同内容'],
    ['question_authorization_required', '无权向该会话提出问题'],
    ['goal_authorization_required', '目标需要重新授权'],
    ['retired_alias_source', '旧产品来源只能读取'],
    ['recovery_busy', '请先停止正在执行的任务'],
    ['outbound_enrollment_tenant_mismatch', '配对到了其他租户'],
    ['outbound_enrollment_missing', '尚无出站注册记录'],
    ['outbound_credential_unavailable', '出站凭据暂不可用']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['mobile_native_runtime_not_ready', 503, 'Service Unavailable', '手机运行服务暂不可用'],
    ['cas_conflict', 409, 'Conflict', '安装状态已变化'],
    ['goal_revision_conflict', 409, 'Conflict', '目标已更新'],
    ['run_not_bound', 409, 'Conflict', '运行任务未绑定'],
    ['outbound_enrollment_missing', 404, 'Not Found', '尚无出站注册记录'],
    ['method_not_allowed', 405, 'Method Not Allowed', '请求方法不受支持']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('generic and account error code translations', () => {
  it.each([
    ['not_found', '请求的内容不存在'],
    ['conflict', '请求与当前状态冲突'],
    ['unauthorized', '请先登录后再继续操作'],
    ['invalid_credentials', '账号或密码不正确'],
    ['login_locked', '尝试次数过多'],
    ['invalid_password', '密码不符合要求'],
    ['fresh_authentication_required', '重新登录并完成验证'],
    ['password_already_set', '已设置过密码'],
    ['account_backend_unavailable', '账号服务暂不可用'],
    ['verified_email_required', '飞书未返回有效邮箱'],
    ['email_already_registered', '该邮箱已有账号'],
    ['external_identity_already_bound', '该飞书身份已关联其他账号'],
    ['local_account_binding_forbidden', '本地默认账号'],
    ['password_login_disabled', '此域名未启用密码登录'],
    ['login_config_unavailable', '暂时无法读取登录方式'],
    ['invalid_registration', '注册信息不符合要求'],
    ['rate_limited', '操作过于频繁']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it.each([
    ['not_found', 404, 'Not Found', '请求的内容不存在'],
    ['conflict', 409, 'Conflict', '请求与当前状态冲突'],
    ['unauthorized', 401, 'Unauthorized', '请先登录后再继续操作'],
    ['login_locked', 429, 'Too Many Requests', '尝试次数过多'],
    ['rate_limited', 429, 'Too Many Requests', '操作过于频繁'],
    ['account_backend_unavailable', 503, 'Service Unavailable', '账号服务暂不可用']
  ])(
    'falls back to the translation for %s without a server message',
    async (code, status, statusText, phrase) => {
      const i18n = setupI18n('zh-CN');
      await i18n.changeLanguage('zh-CN');
      const error = new ApiError(status, statusText, { code });
      expect(error.message).toContain(phrase);
      expect(error.message).not.toContain(statusText);
    }
  );
});

describe('platform error code translations', () => {
  it.each([
    ['NOT_FOUND', '请求的页面或资源不存在'],
    ['INTERNAL_ERROR', '服务暂时异常'],
    ['INVALID_REQUEST', '请求内容无效'],
    ['SERVICE_UNAVAILABLE', '服务暂时不可用'],
    ['AUTHENTICATION_REQUIRED', '请先登录后再继续操作'],
    ['RUN_NOT_FOUND', '任务不存在或无权访问'],
    ['RUN_REFUSED', '任务提交被拒绝'],
    ['RUN_TERMINAL', '任务已结束'],
    ['INVALID_SUBMISSION', '任务提交内容无效'],
    ['IDEMPOTENCY_CONFLICT', '该请求已被使用'],
    ['INVALID_REWIND', '回退请求无效'],
    ['STREAM_LIMIT', '实时连接数量已达上限'],
    ['IMPORT_NOT_FOUND', '导入记录不存在'],
    ['INVALID_APPROVAL', '授权请求无效'],
    ['APPROVAL_REFUSED', '授权请求或策略已变化'],
    ['SESSION_AUTHORIZATION_REVOKED', '会话授权已撤销'],
    ['E100400', '请求标识'],
    ['E100404', '请求追踪记录不存在'],
    ['E100409', '请求追踪归档尚未配置'],
    ['creation_invalid', '创作请求无效'],
    ['creation_failed', '创作操作未完成']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });

  it('translates platform error codes for English readers too', async () => {
    const i18n = setupI18n('en-US');
    await i18n.changeLanguage('en-US');
    const error = new ApiError(404, 'Route not found', {
      error: { code: 'NOT_FOUND', message: 'Route not found' }
    });
    expect(error.message).toBe(
      'The requested page or resource does not exist. Check the address and try again.'
    );
    await i18n.changeLanguage('zh-CN');
  });
});

describe('localizedApiErrorMessage', () => {
  it('explains Feishu registration, identity conflict and expired authorization errors', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    for (const [code, phrase] of [
      ['feishu_registration_failed', '账号初始化'],
      ['feishu_personal_app_registration_failed', '飞书网页登记'],
      ['external_identity_org_mismatch', '飞书企业身份'],
      ['oauth_state_invalid', '重新发起飞书登录'],
      ['bound_user_inactive', '已停用']
    ]) {
      const message = localizedApiErrorMessage(
        new ApiError(403, 'Forbidden', { error: { code } }),
        i18n.t.bind(i18n),
        '统一身份认证失败'
      );
      expect(message).toContain(phrase);
      expect(message).not.toContain('Forbidden');
    }
  });
  const translations: Record<string, string> = {
    'errors.E100002': '密码错误，请重新输入'
  };
  const translate = (key: string, options: { defaultValue: string }) =>
    translations[key] ?? options.defaultValue;

  it('uses the localized message for a known backend error code', () => {
    const error = new ApiError(401, 'Password is incorrect.', {
      code: 'E100002'
    });

    expect(localizedApiErrorMessage(error, translate, '登录失败')).toBe('密码错误，请重新输入');
  });

  it('uses the backend message when the error code has no translation', () => {
    const error = new ApiError(409, 'The account requires manual review.', {
      code: 'manual_review_required'
    });

    expect(localizedApiErrorMessage(error, translate, '登录失败')).toBe(
      'The account requires manual review.'
    );
  });

  it('uses the caller fallback for non-API errors', () => {
    expect(localizedApiErrorMessage(new Error('boom'), translate, '登录失败')).toBe('登录失败');
  });

  it('appends server-authoritative login attempts inside the localized error sentence', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(401, 'Password is incorrect.', {
      code: 'E100002',
      loginAttempt: { remaining: 3, maximum: 5, retryAfterSeconds: 896 }
    });

    expect(
      localizedApiErrorMessage(error, (key, options) => i18n.t(key, options), '登录失败')
    ).toBe('密码错误，请重新输入，剩余重试次数（3/5），896 秒后重置');
  });

  it('keeps the localized base message when login attempt feedback is malformed', async () => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const error = new ApiError(401, 'Password is incorrect.', {
      code: 'E100002',
      loginAttempt: { remaining: '3', maximum: 5, retryAfterSeconds: 896 }
    });

    expect(apiLoginAttempt(error)).toBeUndefined();
    expect(
      localizedApiErrorMessage(error, (key, options) => i18n.t(key, options), '登录失败')
    ).toBe('密码错误，请重新输入');
  });

  it('rejects impossible login attempt ranges', () => {
    const error = new ApiError(401, 'Password is incorrect.', {
      code: 'E100002',
      loginAttempt: { remaining: 6, maximum: 5, retryAfterSeconds: 896 }
    });

    expect(apiLoginAttempt(error)).toBeUndefined();
  });
});

describe('plugin management error code translations', () => {
  it.each([
    ['plugin_management_invalid_request', '插件管理请求无效'],
    ['plugin_management_not_configured', '当前部署未配置插件管理服务'],
    ['plugin_management_not_found', '未找到此插件管理资源'],
    ['plugin_management_conflict', '插件状态已变化或操作未完成'],
    ['plugin_management_permission_denied', '需要插件管理权限'],
    ['idempotency_key_required', '请求缺少幂等键']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const detail = `Plugin management permission is required. [${code}]`;
    const error = new ApiError(403, detail, { code, error: detail });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain('Plugin management');
  });
});

describe('interaction error code translations', () => {
  it.each([
    ['already_human_controlled', '资源已被人工接管'],
    ['not_controller', '控制权已改变，请重新接管。'],
    ['handoff_pending', '正在等待先前操作结束，请稍后重试。'],
    ['observer_missing', '当前无法读取实时页面，请稍后重试。'],
    ['view_not_negotiable', '当前无法使用此资源，请稍后重试。'],
    ['observation_stale', '画面已发生变化，请重试。'],
    ['annotation_invalid', '标注内容无效，请重新选择后重试。'],
    ['delivery_not_found', '未找到此次交付的文件。'],
    ['resource_use_forbidden', '当前账号无权使用此资源，请检查授权后重试。'],
    ['not_implemented', '当前环境暂不支持此操作。'],
    ['transport_error', '连接暂时中断，请稍后重试。']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('MCP approval error code translations', () => {
  it.each([
    ['component_kind', '此连接配置不支持该组件类型'],
    ['mcp_asset_missing', '插件包中缺少 MCP 配置文件'],
    ['size_limit', '连接配置超出大小限制'],
    ['artifact_unavailable', '无法读取插件文件'],
    ['artifact_binding_changed', '插件文件已变化，请刷新后重试。'],
    ['artifact_bytes_changed', '插件文件内容已变化，请刷新后重试。'],
    ['invalid_mcp_artifact', 'MCP 配置文件无效，请检查后重试。'],
    ['component_config_changed', '连接配置与当前版本不一致，请刷新后重试。'],
    ['transport_not_enabled', '当前连接方式暂不支持。'],
    ['package_path_denied', '插件包包含无效路径。'],
    ['package_resource_limit', '插件包资源超出限制。'],
    ['package_bytes_changed', '插件包文件已变化，请刷新后重试。'],
    ['canceled', '操作已取消，请重试。']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'MCP operation refused';
    const error = new ApiError(400, message, { error: { code, message } });
    expect(error.message).toContain(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('ecosystem import, A2A peer and run operation error code translations', () => {
  it.each([
    ['INVALID_MANIFEST', '清单内容无效，请检查后重试。'],
    ['INVALID_ECOSYSTEM_BUNDLE', '生态包内容无效，请检查后重试。'],
    ['ECOSYSTEM_PACKAGE_REJECTED', '未通过审核的插件包不能安装，请修正后重试。'],
    ['PLUGIN_PLATFORM_DISABLED', '当前部署未启用插件安装服务。'],
    ['PLUGIN_UNAUTHORIZED', '需要企业管理员权限。'],
    ['PLUGIN_CONFLICT', '插件包版本已存在或已安装，请刷新后重试。'],
    ['a2a_manage_required', '需要 A2A 对端管理权限。'],
    ['a2a_peer_not_found', '未找到该对端审批记录。'],
    ['a2a_scope_tenant_mismatch', '该对端管理属于其他租户。'],
    ['invalid_a2a_peer_request', '对端请求内容无效，请检查后重试。'],
    ['invalid_account_closure', '请输入当前密码并确认注销账号。'],
    ['DEV_UI_UPSTREAM_UNAVAILABLE', '开发界面服务暂不可用，请确认前端开发服务已启动。'],
    ['APPROVAL_MODE_CONFLICT', '任务或权限状态已变化，请刷新后重试。'],
    ['INVALID_APPROVAL_MODE', '权限设置不合法。'],
    ['SESSION_ACCESS_DENIED', '会话权限已变更，请刷新后重试。'],
    ['SESSION_NOT_FOUND', '会话不存在或无权访问。'],
    ['MODEL_RETRY_UNAVAILABLE', '当前任务无法切换模型。'],
    ['MODEL_RETRY_INACTIVE', '重试已结束或不在当前服务上，请刷新会话。'],
    ['MODEL_SELECTION_REFUSED', '所选模型不可用，请选择其他模型。'],
    ['WEBSITE_TAB_REQUIRED', '未能从当前会话的已授权标签中定位目标网站标签。'],
    ['WEBSITE_TAB_HUMAN_CONTROL', '目标网站标签正在人工接管中。'],
    ['WEBSITE_TAB_BUSY', '目标网站标签正在运行其他任务。'],
    ['DEVICE_AUTH_REQUIRED', '请重新登录后管理设备。'],
    ['MERGE_PLAN_NOT_FOUND', '未找到该账号合并计划。'],
    ['authoring_assist_unavailable', '模型网关暂不可用，请稍后重试或手工填写表单。'],
    ['authoring_assist_no_default_model', '请先在能力中心配置默认模型。'],
    ['WHITEBOARD_UNAVAILABLE', '白板插件暂不可用，请在插件设置中重试。'],
    ['agent_attachment_parse_failed', '附件解析失败或格式不受支持。'],
    ['CONNECTION_INTERACTIONS_UNAVAILABLE', '连接交互暂不可用。'],
    ['INVALID_CONNECTION_RESPONSE', '连接答复无效。'],
    ['CONNECTION_RESPONSE_REFUSED', '连接请求或授权已变化，请刷新后重试。'],
    ['INVALID_MODEL_RETRY', '切换模型请求无效。'],
    ['gateway_key_forbidden', '服务账号已停用。'],
    ['invalid_model_scope', '请选择可用的企业模型。'],
    ['artifact_retained', '文件已被使用，保留了原件读取权限。'],
    ['agent_validation_policy_mismatch', '服务端校验要求与当前请求不一致，请稍后重试。']
  ])('translates %s instead of leaking the English server message', async (code, phrase) => {
    const i18n = setupI18n('zh-CN');
    await i18n.changeLanguage('zh-CN');
    const message = 'English server message';
    const error = new ApiError(409, message, { error: { code, message } });
    expect(error.message).toBe(phrase);
    expect(error.message).not.toContain(message);
  });
});

describe('structured API failure messages', () => {
  it('shows a top-level debug refusal instead of only the HTTP status', () => {
    expect(
      readErrorMessage(
        { code: 'sandbox_unavailable', message: '当前环境未提供智能体调试沙箱。' },
        '请求失败 (422)'
      )
    ).toBe('当前环境未提供智能体调试沙箱。');
    expect(readErrorMessage({ code: 'invalid_request', message: '' }, '请求失败 (422)')).toBe(
      '请求失败 (422)'
    );
  });
  it('shows the Session refusal message', () => {
    expect(
      readErrorMessage(
        { error: { code: 'invalid_request', message: '提交内容不合法。' } },
        'Bad Request'
      )
    ).toBe('提交内容不合法。');
  });
  it('shows the Fastify cause instead of the HTTP label', () => {
    expect(
      readErrorMessage({ error: 'Bad Request', message: 'Invalid request' }, 'Bad Request')
    ).toBe('Invalid request');
  });
});
