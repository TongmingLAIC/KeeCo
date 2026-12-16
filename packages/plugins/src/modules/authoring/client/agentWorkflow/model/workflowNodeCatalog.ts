import type { WorkflowNativeNodeKind } from '@keeco/plugins/agents/client/lifecycle';

export type WorkflowNodeCatalogGroup =
  '基础' | '智能' | '流程' | '人工协作' | '数据' | '安全' | '插件' | '状态';

/**
 * Single source of catalog group order. Material rails render groups from this
 * list instead of a closed literal so a mis-typed group value fails the
 * coverage test below rather than silently dropping the node from the panel.
 */
export const WORKFLOW_NODE_CATALOG_GROUP_ORDER: readonly WorkflowNodeCatalogGroup[] = [
  '基础',
  '智能',
  '流程',
  '人工协作',
  '数据',
  '安全',
  '插件',
  '状态'
];

export interface WorkflowNodeCatalogDefinition {
  kind: WorkflowNativeNodeKind;
  title: string;
  description: string;
  group: WorkflowNodeCatalogGroup;
}

/**
 * Product-facing names and descriptions for native workflow nodes.
 *
 * Keep this metadata independent from React and the canvas framework so the material
 * drawer, runtime observation and validation surfaces use the same language.
 */
export const WORKFLOW_NODE_CATALOG_DEFINITIONS: readonly WorkflowNodeCatalogDefinition[] = [
  {
    kind: 'Start',
    title: '开始',
    description: '接收触发输入并启动工作流',
    group: '基础'
  },
  {
    kind: 'Input',
    title: '输入',
    description: '定义工作流接收的数据',
    group: '基础'
  },
  {
    kind: 'Output',
    title: '输出',
    description: '整理工作流返回的数据',
    group: '基础'
  },
  {
    kind: 'End',
    title: '结束',
    description: '结束当前执行路径',
    group: '基础'
  },
  {
    kind: 'Transform',
    title: '数据转换',
    description: '使用表达式整理和转换数据',
    group: '基础'
  },
  {
    kind: 'Prompt',
    title: '提示词模板',
    description: '整理可复用文本，并组合多个上游内容',
    group: '基础'
  },
  {
    kind: 'Text',
    title: '文本处理',
    description: '拆分、合并、替换或正则提取文本',
    group: '基础'
  },
  {
    kind: 'Json',
    title: 'JSON 处理',
    description: '按声明结构解析或序列化 JSON',
    group: '基础'
  },
  {
    kind: 'ModelCall',
    title: '大模型调用',
    description: '调用已授权大模型完成生成、总结或分类',
    group: '智能'
  },
  {
    kind: 'AgentCall',
    title: '智能体调用',
    description: '调用已发布的智能体',
    group: '智能'
  },
  {
    kind: 'SubWorkflow',
    title: '子工作流',
    description: '调用已发布的工作流，可同步等待输出或异步触发',
    group: '智能'
  },
  {
    kind: 'IntentDetector',
    title: '意图识别',
    description: '用模型把输入归类到已声明的意图',
    group: '智能'
  },
  {
    kind: 'ToolLoop',
    title: '工具循环',
    description: '根据模型返回的工具请求决定继续或结束',
    group: '智能'
  },
  {
    kind: 'AuthorizationProbe',
    title: '授权探针',
    description: '验证工具调用的权限检查',
    group: '安全'
  },
  {
    kind: 'Condition',
    title: '条件分支',
    description: '满足不同条件时走不同路径',
    group: '流程'
  },
  {
    kind: 'Router',
    title: '路由',
    description: '按优先级匹配执行路径',
    group: '流程'
  },
  {
    kind: 'Loop',
    title: '循环',
    description: '逐项处理一组数据，并限制最大次数',
    group: '流程'
  },
  {
    kind: 'Batch',
    title: '批量处理',
    description: '把一组数据按固定分块逐批处理，并汇总每批结果',
    group: '流程'
  },
  {
    kind: 'Break',
    title: '终止循环',
    description: '当前迭代完成后立即退出所在循环',
    group: '流程'
  },
  {
    kind: 'Continue',
    title: '跳过本轮',
    description: '跳过当前迭代剩余步骤，直接进入下一轮',
    group: '流程'
  },
  {
    kind: 'Parallel',
    title: '多路分支',
    description: '从同一步启动多个独立路径',
    group: '流程'
  },
  {
    kind: 'Join',
    title: '汇聚',
    description: '等待并合并多个分支的结果',
    group: '流程'
  },
  {
    kind: 'VariableAggregator',
    title: '变量聚合',
    description: '按声明顺序取第一个有值的上游输出并发布',
    group: '流程'
  },
  {
    kind: 'Wait',
    title: '等待',
    description: '暂停一段时间后继续',
    group: '流程'
  },
  {
    kind: 'Schedule',
    title: '定时',
    description: '按时区和 Cron 表达式定时触发',
    group: '流程'
  },
  {
    kind: 'EventReceive',
    title: '接收事件',
    description: '收到指定事件后继续',
    group: '流程'
  },
  {
    kind: 'HumanApproval',
    title: '人工审批',
    description: '等待人工确认后继续',
    group: '人工协作'
  },
  {
    kind: 'Question',
    title: '人机问答',
    description: '向执行发起人提问，收到回答或超时后继续',
    group: '人工协作'
  },
  {
    kind: 'MessageReply',
    title: '回复消息',
    description: '把生成内容作为助手消息回复到当前会话',
    group: '人工协作'
  },
  {
    kind: 'DocumentOperation',
    title: '文档处理',
    description: '按需连接办公套件，创建、读取或更新文档',
    group: '数据'
  },
  {
    kind: 'SpreadsheetOperation',
    title: '表格操作',
    description: '按需连接办公套件，读取、追加或更新表格',
    group: '数据'
  },
  {
    kind: 'KnowledgeRetrieve',
    title: '知识检索',
    description: '从已启用的知识库或检索插件查找内容',
    group: '数据'
  },
  {
    kind: 'PluginCall',
    title: '插件调用',
    description: '调用插件、技能或 MCP 服务',
    group: '插件'
  },
  {
    kind: 'WebhookCall',
    title: 'Webhook 请求',
    description: '直接配置 HTTPS 地址，或复用企业连接',
    group: '插件'
  },
  {
    kind: 'SendMessage',
    title: '发送消息',
    description: '按需连接飞书、企业微信、钉钉等消息渠道',
    group: '人工协作'
  },
  {
    kind: 'SendEmail',
    title: '发送邮件',
    description: '按需选择企业邮箱连接并发送邮件',
    group: '人工协作'
  },
  {
    kind: 'ArtifactExecution',
    title: '自定义执行',
    description: '调用已验证的自定义执行服务',
    group: '插件'
  },
  {
    kind: 'Checkpoint',
    title: '检查点',
    description: '保存进度，失败后可从这里恢复',
    group: '状态'
  },
  {
    kind: 'Compensate',
    title: '补偿',
    description: '撤销指定步骤造成的外部影响',
    group: '状态'
  },
  {
    kind: 'MemoryRead',
    title: '召回会话记忆',
    description: '按查询召回当前会话已经积累的长期记忆',
    group: '状态'
  },
  {
    kind: 'MemoryWrite',
    title: '写入会话记忆',
    description: '把一条消息追加到当前会话记忆供后续召回',
    group: '状态'
  }
];

/**
 * Extra search keywords per node beyond title/description/kind. English wire
 * names and common synonyms so the material search finds nodes the way users
 * actually ask for them (e.g. "llm" finds 大模型调用).
 */
export const WORKFLOW_NODE_SEARCH_ALIASES: Readonly<
  Record<WorkflowNativeNodeKind, readonly string[]>
> = {
  Start: ['start', '触发', '入口'],
  Input: ['input', '入参', '输入参数'],
  Output: ['output', '出参', '输出参数', '返回'],
  End: ['end', '终止', '结束节点'],
  Transform: ['transform', '表达式', '转换', '映射'],
  Text: ['text', 'string', '文本', '拆分', '正则', 'regex', '大小写'],
  Json: ['json', 'parse', 'stringify', '序列化', '解析'],
  Prompt: ['prompt', '提示词', '模板', '拼装'],
  ModelCall: ['llm', 'model', '大语言模型', '模型生成', '大模型'],
  AgentCall: ['agent', 'bot', '智能体', '子代理'],
  SubWorkflow: ['subworkflow', 'subflow', 'workflow', '子流程', '嵌套流程', '工作流调用'],
  IntentDetector: ['intent', 'classifier', '意图', '分类'],
  ToolLoop: ['tool', '工具', '工具调用'],
  Condition: ['if', 'else', '条件', '分支'],
  Router: ['route', 'switch', '路由分发', '选择器', '优先级'],
  Loop: ['for', 'foreach', '迭代', '循环', '遍历'],
  Batch: ['batch', 'chunk', '分批', '批量', '分块'],
  Break: ['break', '跳出', '中断', '退出循环'],
  Continue: ['continue', '跳过', '下一轮', '跳过本轮'],
  Parallel: ['parallel', '并发', '多分支', '同时执行'],
  Join: ['join', '汇聚', '合并分支', '等待分支'],
  VariableAggregator: ['aggregator', 'coalesce', '变量聚合', '首个非空', '聚合'],
  Wait: ['sleep', 'delay', '延时', '等待时长'],
  Schedule: ['cron', '定时触发', '调度'],
  EventReceive: ['event', '事件订阅', '监听事件'],
  HumanApproval: ['approval', '人工确认', '审批', '批准'],
  Question: ['question', '问答', '提问', '人工确认', '人机交互'],
  PluginCall: ['plugin', 'mcp', 'skill', '插件', '技能', '外部插件'],
  WebhookCall: ['webhook', 'http', '回调', '外部请求'],
  SendMessage: ['im', '消息渠道', '飞书', '企微', '钉钉', '群通知'],
  SendEmail: ['email', 'smtp', '邮件', '邮箱'],
  DocumentOperation: ['doc', 'document', 'word', '文档读写', '办公文档'],
  SpreadsheetOperation: ['excel', 'sheet', '电子表格', '表格读写'],
  KnowledgeRetrieve: ['knowledge', 'rag', '知识库', '检索', '召回'],
  ArtifactExecution: ['artifact', '沙箱执行', '自定义服务', '制品执行'],
  Checkpoint: ['checkpoint', '快照', '断点恢复'],
  Compensate: ['compensate', 'saga', '补偿回滚', '撤销影响'],
  MemoryRead: ['memory', '长期记忆', '记忆召回', '会话记忆'],
  MemoryWrite: ['memory', '写入记忆', '记忆追加', '会话记忆'],
  MessageReply: ['reply', '回复', '消息回复', '会话回复', '助手消息'],
  AuthorizationProbe: ['authorization probe', 'authz', '授权探针', '授权测试', '安全验证']
};

const WORKFLOW_NODE_CATALOG_BY_KIND = new Map<string, WorkflowNodeCatalogDefinition>(
  WORKFLOW_NODE_CATALOG_DEFINITIONS.map((definition) => [definition.kind, definition])
);

export function workflowNodeKindLabel(kind: string): string {
  return WORKFLOW_NODE_CATALOG_BY_KIND.get(kind)?.title ?? '扩展节点';
}
