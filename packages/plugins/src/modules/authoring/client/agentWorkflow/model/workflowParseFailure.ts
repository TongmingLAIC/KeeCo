import { SpecificationParseError } from '@keeco/contracts/graph-definition-parser';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

const SPECIFICATION_MESSAGES: Record<string, string> = {
  'required property is missing': '缺少必填项',
  'text is too long': '文本过长',
  'greeting exceeds maximum length': '开场白超过最大长度',
  'too many suggested questions': '推荐问题数量超出上限',
  'suggested question cannot be blank': '推荐问题不能为空',
  'suggested question exceeds maximum length': '推荐问题超过最大长度',
  'follow-up instruction exceeds maximum length': '追问指令超过最大长度',
  'follow-up instruction is required when enabled': '启用追问时必须填写追问指令',
  'displayName must be at most 80 characters': '显示名称不能超过 80 个字符',
  'displayName must be a single line': '显示名称只能是一行',
  'Agent operations fail the current turn and do not expose Workflow failure routes':
    '智能体操作失败会结束当前轮次，不支持工作流失败分支',
  'default output values require the defaultValue failure mode':
    '声明默认输出值时必须使用 defaultValue 失败模式',
  'defaultValue mode must declare one default per declared output':
    'defaultValue 模式需要为每个输出声明一个默认值',
  'default output names must be unique': '默认输出名称不能重复',
  'defaultValue mode must cover every declared output': 'defaultValue 模式必须覆盖所有已声明的输出',
  'defaults may only reference declared outputs': '默认值只能引用已声明的输出',
  'only applies to join aggregation': '仅适用于聚合模式为 join 的配置',
  'expected one normalized body node output reference': '需要一个规范化的循环体节点输出引用',
  'temperatureMilli must be in [0, 2000]': 'temperatureMilli 必须在 [0, 2000] 范围内',
  'topPMilli must be in [0, 1000]': 'topPMilli 必须在 [0, 1000] 范围内',
  'maxOutputTokens must be in [0, 1000000]': 'maxOutputTokens 必须在 [0, 1000000] 范围内',
  'frequencyPenaltyMilli must be in [-2000, 2000]':
    'frequencyPenaltyMilli 必须在 [-2000, 2000] 范围内',
  'presencePenaltyMilli must be in [-2000, 2000]':
    'presencePenaltyMilli 必须在 [-2000, 2000] 范围内',
  'topK must be in [0, 1000]': 'topK 必须在 [0, 1000] 范围内',
  'responseFormat must be text or json_object': 'responseFormat 只能是 text 或 json_object',
  'instructions must not be empty': '任务说明不能为空',
  'description must be between 1 and 1024 characters': '描述长度必须在 1 到 1024 个字符之间',
  'agent tools must be unique': '智能体工具不能重复',
  'only applies to split or join': '仅适用于 split 或 join 模式',
  'oldValue and newValue only apply to replace': 'oldValue 和 newValue 只能用于 replace 操作',
  'pattern and flags only apply to regexExtract': 'pattern 和 flags 只能用于 regexExtract 操作',
  'pattern is not a valid regular expression': '正则表达式无效',
  'only applies to parse': '仅适用于 parse 操作',
  'index is a reserved loop local': 'index 是循环保留变量名',
  'at most 10 options are allowed': '最多允许 10 个选项',
  'options must not be blank': '选项不能为空',
  'each option is limited to 200 characters': '每个选项不能超过 200 个字符',
  'options must be unique': '选项不能重复',
  'expected at least one aggregation group': '至少需要一个聚合分组',
  'expected at least one source reference': '至少需要一个来源引用',
  'expected one normalized node output reference': '需要一个规范化的节点输出引用',
  'error is a reserved control port': 'error 是保留的控制端口',
  'expected at least one intent': '至少需要一个意图',
  'intent name must not equal defaultPort': '意图名称不能与默认端口相同',
  'intent names must be unique': '意图名称不能重复',
  'description must be at most 2000 characters': '描述不能超过 2000 个字符',
  'expected at most 10 examples': '最多允许 10 个示例',
  'example must be at most 500 characters': '示例不能超过 500 个字符',
  'expected one normalized branch node output reference': '需要一个规范化的分支节点输出引用',
  'direct mode is supported only by WebhookCall': 'direct 模式仅支持 WebhookCall 节点',
  'direct webhook endpoint must use https': 'direct 模式的 Webhook 地址必须使用 https',
  'approver user ids must be unique': '审批人不能重复',
  'cannot exceed timeoutSeconds': '不能超过超时时间',
  'exactly one of value or secretRef is required': 'value 与 secretRef 必须且只能填写一项',
  'expected a governed secret:// reference': '必须使用受管密钥引用（secret://）',
  'at least two values are required': '至少需要两个值',
  'index is a reserved map local': 'index 是映射保留变量名',
  'option value must be scalar': '选项值必须是标量',
  'description must be at most 500 characters': '描述不能超过 500 个字符',
  'null schema cannot redundantly declare nullable': 'null 结构不能重复声明 nullable',
  'schema formats are only valid for string schemas': 'format 仅适用于文本结构',
  'enum values must be unique': '枚举值不能重复',
  'property names must be unique': '属性名称不能重复',
  'required property is not declared': '必填属性未在属性列表中声明',
  'required properties must be unique': '必填属性不能重复',
  'array schema requires closed items': '列表结构必须声明元素结构',
  'array schema cannot declare object members': '列表结构不能声明对象成员',
  'scalar schema cannot declare object members': '标量结构不能声明对象成员',
  'plaintext secret is forbidden': '禁止使用明文密钥',
  'invalid required tool policy': '必需工具策略无效',
  'invalid research source or delivery policy': '研究来源或交付策略无效',
  'expected a UUID v7 workflow reference': '工作流引用必须是 UUID v7',
  'invalid connector authorization reference': '连接器授权引用无效',
  'select one account per connector': '每个连接器只能选择一个账号',
  'backreferences are outside the supported regex subset': '正则表达式不支持反向引用',
  'lookbehind is outside the supported regex subset': '正则表达式不支持后行断言',
  'lookahead is outside the supported regex subset': '正则表达式不支持先行断言',
  'named groups are outside the supported regex subset': '正则表达式不支持命名分组'
};

function specificationDetailText(detail: string): string {
  const direct = SPECIFICATION_MESSAGES[detail];
  if (direct) return interfaceCopy(direct);
  if (detail === 'expected an object')
    return interfaceCopy('应为{{v0}}', { v0: interfaceCopy('对象') });
  if (detail === 'expected an array')
    return interfaceCopy('应为{{v0}}', { v0: interfaceCopy('列表') });
  if (detail === 'expected a string')
    return interfaceCopy('应为{{v0}}', { v0: interfaceCopy('文本') });
  if (detail === 'expected a non-empty string') return interfaceCopy('文本不能为空');
  if (detail === 'expected a boolean')
    return interfaceCopy('应为{{v0}}', { v0: interfaceCopy('布尔值') });
  if (detail === 'expected a safe integer')
    return interfaceCopy('应为{{v0}}', { v0: interfaceCopy('整数') });
  if (detail === 'maximum is 100') return interfaceCopy('不能大于 {{v0}}', { v0: 100 });
  for (const limit of ['64', '256', '512'])
    if (detail === `expected at most ${limit} characters`)
      return interfaceCopy('长度不能超过 {{v0}}', { v0: limit });
  let match = /^unknown property (.+)$/.exec(detail);
  if (match) return interfaceCopy('未声明的配置项「{{v0}}」', { v0: match[1] });
  match = /^expected a safe integer between (\S+) and (\S+)$/.exec(detail);
  if (match)
    return interfaceCopy('应为 {{v0}} 到 {{v1}} 之间的整数', { v0: match[1], v1: match[2] });
  match = /^unsupported value (.*)$/.exec(detail);
  if (match) return interfaceCopy('取值不受支持：{{v0}}', { v0: match[1] });
  match = /^invalid normalized identifier (.*)$/.exec(detail);
  if (match) return interfaceCopy('标识符格式无效：{{v0}}', { v0: match[1] });
  match = /^invalid stable dependency identifier (.*)$/.exec(detail);
  if (match) return interfaceCopy('依赖标识符格式无效：{{v0}}', { v0: match[1] });
  match = /^invalid schema property name (.*)$/.exec(detail);
  if (match) return interfaceCopy('属性名称格式无效：{{v0}}', { v0: match[1] });
  match = /^invalid schema reference (.*)$/.exec(detail);
  if (match) return interfaceCopy('结构引用无效：{{v0}}', { v0: match[1] });
  match = /^trigger payload does not match kind (.*)$/.exec(detail);
  if (match) return interfaceCopy('触发器数据与类型 {{v0}} 不匹配', { v0: match[1] });
  match = /^invalid normalized path (.*)$/.exec(detail);
  if (match) return interfaceCopy('路径格式无效：{{v0}}', { v0: match[1] });
  match = /^mutable or invalid revision (.*)$/.exec(detail);
  if (match) return interfaceCopy('版本摘要无效：{{v0}}', { v0: match[1] });
  match = /^node kind (.*) does not belong to this specification$/.exec(detail);
  if (match) return interfaceCopy('节点类型 {{v0}} 不属于当前规范', { v0: match[1] });
  match = /^invalid schema name (.*)$/.exec(detail);
  if (match) return interfaceCopy('数据结构名称无效：{{v0}}', { v0: match[1] });
  match = /^configuration does not match node kind (.*)$/.exec(detail);
  if (match) return interfaceCopy('配置与节点类型 {{v0}} 不匹配', { v0: match[1] });
  match = /^invalid environment binding (.*)$/.exec(detail);
  if (match) return interfaceCopy('环境变量绑定无效：{{v0}}', { v0: match[1] });
  match = /^plaintext secret configuration (.*) is forbidden$/.exec(detail);
  if (match) return interfaceCopy('禁止明文配置密钥 {{v0}}', { v0: match[1] });
  match = /^expression payload does not match kind (.*)$/.exec(detail);
  if (match) return interfaceCopy('表达式数据与类型 {{v0}} 不匹配', { v0: match[1] });
  match = /^invalid (.*) arity$/.exec(detail);
  if (match) return interfaceCopy('{{v0}} 运算的参数数量无效', { v0: match[1] });
  match = /^scalar payload does not match kind (.*)$/.exec(detail);
  if (match) return interfaceCopy('标量数据与类型 {{v0}} 不匹配', { v0: match[1] });
  match = /^non-canonical decimal (.*)$/.exec(detail);
  if (match) return interfaceCopy('数字格式不规范：{{v0}}', { v0: match[1] });
  match = /^enum scalar (.*) does not match schema (.*)$/.exec(detail);
  if (match)
    return interfaceCopy('枚举值类型 {{v0}} 与结构类型 {{v1}} 不匹配', {
      v0: match[1],
      v1: match[2]
    });
  match = /^items are not allowed for (.*)$/.exec(detail);
  if (match) return interfaceCopy('{{v0}} 结构不允许声明元素结构', { v0: match[1] });
  match = /^expected Agent, received (.*)$/.exec(detail);
  if (match) return interfaceCopy('类型应为智能体，实际为 {{v0}}', { v0: match[1] });
  match = /^expected Workflow, received (.*)$/.exec(detail);
  if (match) return interfaceCopy('类型应为工作流，实际为 {{v0}}', { v0: match[1] });
  return interfaceCopy('配置无效');
}

function specificationFailureText(message: string): string {
  const match = /^Invalid specification at (.*?): ([\s\S]*)$/.exec(message);
  if (!match) return interfaceCopy('配置无效');
  return specificationDetailText(match[2]!.trim());
}

/**
 * Parser and JSON diagnostics carry English text; only known messages and already
 * localized copy reach the UI, and unknown diagnostics use the caller's fallback.
 */
export function workflowFailureText(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) {
    if (/[\u3400-\u9fff]/u.test(error)) return error;
    if (error.startsWith('Invalid specification at ')) return specificationFailureText(error);
  }
  if (error instanceof Error) {
    if (/[\u3400-\u9fff]/u.test(error.message)) return error.message;
    if (
      error instanceof SpecificationParseError ||
      error.message.startsWith('Invalid specification at ')
    )
      return specificationFailureText(error.message);
    if (error.name === 'ZodError') return interfaceCopy('配置无效');
    if (error instanceof SyntaxError) return interfaceCopy('JSON 内容格式无效');
  }
  return interfaceCopy(fallback);
}
