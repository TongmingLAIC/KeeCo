import { expect, it } from 'vitest';
import { knownFailureText, modelFailureText, toolFailureText } from './executionFailure';

it('distinguishes Zhipu 1113 from exhausted quota without displaying upstream text', () => {
  const code = 'provider_quota_exceeded';
  for (const step of ['查询模型参数', '调用模型']) {
    const failure = { code, message: `智谱${step}失败（1113）。private-value` };
    expect(knownFailureText({ failure })).toContain('Coding Plan');
    expect(modelFailureText({ failure })).toContain('1113');
    expect(knownFailureText({ failure })).not.toContain('private-value');
  }
  expect(knownFailureText({ failure: { code, message: 'other 1113' } })).toBe('模型服务额度不足');
});

it('says when a task has used its model calls and how to go on', () => {
  const failure = { code: 'bridge_settled_failed', message: 'run_model_calls_exhausted' };
  expect(modelFailureText({ failure })).toContain('模型调用次数已用完');
  expect(knownFailureText({ failure })).toContain('继续');
});

it('shows a model connection failure recorded under the legacy bridge settlement code', () => {
  expect(
    modelFailureText({
      failure: { code: 'bridge_settled_failed', message: 'connected_model_unavailable' }
    })
  ).toContain('所选企业模型当前不可用');
});
it('shows the recorded HTTP status and includes a provider code only when it was recorded', () => {
  const historical = knownFailureText({
    failure: { code: 'bridge_settled_failed', message: 'model provider HTTP 400' }
  });
  expect(historical).toContain('HTTP 400');
  expect(historical).not.toContain('1210');
  expect(
    knownFailureText({
      failure: { code: 'provider_http_error', message: 'model provider HTTP 400 (1210)' }
    })
  ).toContain('服务代码 1210');
});

it.each([
  ['invalid arguments: schema mismatch', '工具调用参数不符合要求'],
  ['参数无效："script" 必填。请在重试前提供正确参数。', '工具调用参数不符合要求'],
  ['此文档或来源文件权限已关闭。', '避免重复创建'],
  ['生成已启动（generationId=private-id，已完成 0/14 页）。', '无需重新创建文档'],
  [
    'ppt/slideLayouts/slideLayout1.xml 的占位符放不下这段内容。请改版式或拆页，不要删掉内容。',
    '调整版式或拆页'
  ],
  ['Error: Native tool owner closed', '本次操作结果未确认'],
  ['Error: tool_result_not_found', '未找到工具执行结果。'],
  ['tool_result_ambiguous', '有多条工具执行记录匹配。']
])('explains known failure %s without exposing raw diagnostics', (error, expected) => {
  expect(toolFailureText(error)).toContain(expected);
  expect(toolFailureText({ message: error })).toContain(expected);
});
it('does not expose arbitrary provider diagnostics', () => {
  expect(toolFailureText('secret-provider-value')).toBeUndefined();
  expect(toolFailureText('[unrecognized]')).toBeUndefined();
  expect(toolFailureText('[{"message":"private"}]')).toBeUndefined();
  expect(toolFailureText('[{"code":"custom","path":[],"message":"private argument"}]')).toBe(
    '工具调用参数不符合要求，未能完成此操作。'
  );
});
it('explains the historical receipt failure on an already settled continuation', () => {
  expect(
    knownFailureText({
      failure: { code: 'bridge_settled_failed', message: 'memory_history_envelope_unsupported' }
    })
  ).toBe('读取历史工具记录时中断。');
});
it('explains a historical Office input failure without presenting it as a provider failure', () => {
  expect(
    knownFailureText({
      failure: { code: 'bridge_settled_failed', message: 'office_history_source_unavailable' }
    })
  ).toContain('历史文档操作记录未通过校验');
});

it.each(['application_dependency_declaration_required', 'application_call_declaration_required'])(
  'explains settled authorization failure %s instead of suggesting another blind retry',
  (message) => {
    expect(knownFailureText({ failure: { code: 'bridge_settled_failed', message } })).toContain(
      '内部执行授权校验未通过'
    );
    expect(knownFailureText({ failure: { code: message } })).toBe(
      '内部执行授权校验未通过，此操作尚未执行。'
    );
  }
);
it.each(['tool_recovery_exhausted', 'decision_blocked:tool_recovery_exhausted'])(
  'explains exhausted retries for %s',
  (message) => {
    expect(knownFailureText({ failure: { message } })).toBe(
      '同一操作连续失败，已停止重试。已保存的内容仍可使用。'
    );
  }
);
it('reports an operation whose result could not be confirmed', () => {
  expect(
    knownFailureText({
      failure: {
        code: 'unknown_side_effect',
        message: 'run r1 ended with an unconfirmed external effect: test.effect call tool:1'
      }
    })
  ).toBe('有一项操作的结果未确认。请先核对操作结果，再决定是否重试。');
});
it('reports an operation whose result could not be confirmed', () => {
  expect(
    knownFailureText({
      failure: {
        code: 'unknown_side_effect',
        message: 'run r1 ended with an unconfirmed external effect: test.effect call tool:1'
      }
    })
  ).toBe('有一项操作的结果未确认。请先核对操作结果，再决定是否重试。');
});

it('names browser capacity and busy refusals in the UI language instead of the English refusal', () => {
  const capacity = JSON.stringify({
    code: 'capacity_exceeded',
    message:
      'All 1 pages of this node are in use, so nothing was opened. Leave existing tabs open. Continue in a page this session already has, or read a public page with web.fetch.',
    recovery: 'retry'
  });
  expect(toolFailureText(capacity, 'DISPATCH_REFUSED')).toBe(
    '当前节点可同时打开的页面已达上限。请关闭不需要的页面或停止一个资源后重试。'
  );
  expect(toolFailureText(capacity, 'DISPATCH_REFUSED')).not.toContain('All 1 pages');
  const busy = JSON.stringify({
    code: 'resource_busy',
    message: 'lease refused: held by another',
    recovery: 'retry'
  });
  expect(toolFailureText(busy, 'DISPATCH_REFUSED')).toBe('资源正被占用，请稍后重试。');
  expect(toolFailureText(busy, 'DISPATCH_REFUSED')).not.toContain('lease refused');
});

it.each([
  ['target_changed', '操作目标已变化，请重新观察后再试。'],
  ['observation_stale', '画面已发生变化，请重试。'],
  ['capability_unavailable', '当前资源不支持这个操作。'],
  ['authorization_revoked', '此资源的使用权限已撤销，请重新授权后继续。'],
  ['permission_required', '需要先授予所需的系统权限。'],
  ['model_vision_required', '当前模型不支持读取画面，请切换支持图像的模型。'],
  ['node_offline', '设备已断开，请等待重新连接。'],
  ['lease_expired', '控制权已过期，请重新接管。'],
  ['fence_rejected', '控制权已改变，请重新接管。'],
  ['operation_unknown', '操作结果无法确认，请重新观察后再试。'],
  ['result_too_large', '画面或结果超出大小限制。'],
  ['invalid_request', '操作参数无效，请重新操作。'],
  ['cleanup_failed', '资源清理未完成，请联系管理员。'],
  ['precondition_node_offline', '设备节点离线，请等待重新连接。'],
  ['precondition_run_dead', '所属任务已结束。'],
  ['precondition_login_expired', '当前登录已失效，请人工接管。'],
  ['precondition_authorization_revoked', '运行授权已失效。'],
  ['precondition_deadline_passed', '任务已超过截止时间。'],
  ['precondition_budget_exhausted', '任务调用次数已用尽。']
])(
  'names the structured refusal %s in the UI language instead of its English JSON',
  (code, expected) => {
    const refusal = JSON.stringify({
      code,
      message: 'private provider detail',
      recovery: 'reconfigure',
      retryable: false
    });
    expect(toolFailureText(refusal, 'DISPATCH_REFUSED')).toBe(expected);
    expect(toolFailureText(refusal)).toBe(expected);
  }
);

it('keeps a localized interaction refusal message and explains a missing computer resource', () => {
  const localized = JSON.stringify({
    code: 'permission_required',
    message: '请解锁电脑并返回普通桌面。',
    recovery: 'takeover',
    retryable: false
  });
  expect(toolFailureText(localized, 'permission_required')).toBe('请解锁电脑并返回普通桌面。');
  expect(toolFailureText('Error: computer_resource_required: open a computer resource first')).toBe(
    '当前会话还未连接电脑。请先打开「电脑操作」并连接桌面后继续。'
  );
});

it('uses the typed Office receipt even if the model-facing wording changes', () => {
  expect(toolFailureText('another provider message', 'office.not_found')).toContain('未找到文档');
  expect(
    toolFailureText('another provider message', 'office.publication_review_pending')
  ).toContain('草稿已保存');
  expect(toolFailureText('private provider error', 'office.publication_review_stalled')).toContain(
    '尚未发布'
  );
  expect(toolFailureText('office: document or proposal not found')).toContain('未找到文档');
});

it('distinguishes the recovery actions recorded for an Office export and a stale history reference', () => {
  const old =
    '内容核验暂未完成，草稿已保存。可对同一文档重试导出；不要重新创建文档。. 请在重试前提供正确参数。';
  expect(toolFailureText(old)).toContain('同一文档');
  const last = '内容核验超时，草稿已保存。已完成 73 条初核、32 条复核。继续导出将从这里接续。';
  expect(toolFailureText(last, 'office.publication_review_timeout')).toBe(last);
  expect(toolFailureText('private upstream error', 'office.publication_review_rejected')).toContain(
    '补充依据'
  );
  expect(
    knownFailureText({ failure: { message: 'office_catalog_history_source_changed' } })
  ).toContain('主题或模板');
});

it.each([
  [
    'model_dlp_input_denied',
    '模型内容策略拒绝了本次输入。',
    '本次输入未通过所用模型资源的内容检查'
  ],
  ['model_dlp_output_denied', '模型内容策略拒绝了本次输出。', '模型响应未通过内容检查'],
  [
    'model_dlp_transport_unsupported',
    '模型内容策略要求输入和输出为可检查的文本。',
    '当前音频或媒体通道尚不能完成该检查'
  ],
  ['model_dlp_policy_unavailable', '模型内容策略暂不可用。', '无法读取所用模型资源的内容规则'],
  ['provider_unreachable', '模型供应商请求失败。', '无法连接模型服务']
])('explains localized content-policy failure %s', (code, message, expected) => {
  expect(modelFailureText({ failure: { code, message } })).toContain(expected);
  expect(modelFailureText({ failure: { code: message } })).toContain(expected);
});
