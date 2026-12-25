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
