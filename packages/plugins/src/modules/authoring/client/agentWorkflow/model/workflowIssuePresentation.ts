import type { NativeNodeKind } from '@keeco/contracts/graph-definition';
import type { WorkflowValidationIssue } from './workflowValidation';

export interface WorkflowIssuePresentation {
  title: string;
  guidance: string;
  /** Kept for support and diagnostics, but never used as the primary user copy. */
  technicalDetails: string;
}

/**
 * Converts structural validation facts into a short, actionable checklist.
 *
 * Workflow validation deliberately keeps exact paths and identifiers for
 * diagnostics. Product surfaces should explain what the user needs to finish
 * without making those implementation details the main message.
 */
export function presentWorkflowIssue(
  issue: WorkflowValidationIssue,
  nodeKind?: NativeNodeKind
): WorkflowIssuePresentation {
  const common = {
    technicalDetails: issue.message
  };
  const reasonPresentation = workflowIssueReasonPresentation(issue.reason, common);
  if (reasonPresentation) return reasonPresentation;
  switch (issue.code) {
    case 'incomplete_control_flow':
      return {
        ...common,
        title: '还没有连接下一步',
        guidance: '从右侧出口连接后续步骤；暂时不用的分支可以删除。'
      };
    case 'unreachable_node':
      return {
        ...common,
        title: '这一步还没有接入流程',
        guidance: '从上一步连接到左侧入口，运行时才会执行这里。'
      };
    case 'dead_end_node':
      return {
        ...common,
        title: '这一步之后没有结束路径',
        guidance: '继续连接后续步骤，最终到达“结束”。'
      };
    case 'unresolved_dependency':
      return unresolvedDependencyPresentation(issue, nodeKind, common);
    case 'variable_not_found':
    case 'variable_out_of_scope':
      return {
        ...common,
        title: '选择的上游内容不可用',
        guidance: '重新选择当前步骤之前已经产生的内容。'
      };
    case 'expression_invalid':
      return {
        ...common,
        title: '填写的规则还不能执行',
        guidance: '使用变量选择器重新设置规则，或补全缺少的固定值。'
      };
    case 'schema_not_found':
    case 'type_mismatch':
      return {
        ...common,
        title: '输入内容的格式不匹配',
        guidance: '换一个上游内容，或先用“数据转换”整理格式。'
      };
    case 'configuration_mismatch':
      return configurationPresentation(issue, nodeKind, common);
    case 'duplicate_node_id':
      return {
        ...common,
        title: '有两个步骤发生了冲突',
        guidance: '删除其中一个重复步骤，或重新添加该步骤后再保存。'
      };
    case 'duplicate_edge':
    case 'missing_node':
    case 'invalid_control_port':
      return {
        ...common,
        title: '这条连线已经失效',
        guidance: '移除这条连线，再连接一次正确的入口和出口。'
      };
    case 'entry_node_missing':
      return {
        ...common,
        title: '工作流缺少开始步骤',
        guidance: '添加“开始”并把它设为流程入口。'
      };
    default:
      return {
        ...common,
        title: '这一步还没有准备好',
        guidance: '展开节点，按表单中的提示补全必填内容。'
      };
  }
}

function workflowIssueReasonPresentation(
  reason: WorkflowValidationIssue['reason'],
  common: Pick<WorkflowIssuePresentation, 'technicalDetails'>
): WorkflowIssuePresentation | undefined {
  switch (reason) {
    case 'prompt_template_required':
      return {
        ...common,
        title: '提示词内容还没填写',
        guidance: '写下要生成的内容；需要动态内容时，可以插入上游变量。'
      };
    case 'model_required':
      return {
        ...common,
        title: '还没有选择模型',
        guidance: '在“使用哪个模型”中选择一个已授权模型。'
      };
    case 'model_input_required':
      return {
        ...common,
        title: '还没有告诉模型要处理什么',
        guidance: '选择一个上游内容，或在输入中填写固定内容。'
      };
    case 'decision_predicate_required':
      return {
        ...common,
        title: '分支条件还没设置',
        guidance: '选择上游变量并设置判断关系和值。'
      };
    case 'transform_expression_required':
      return {
        ...common,
        title: '还没有设置转换结果',
        guidance: '选择上游内容并整理成这一步需要输出的数据。'
      };
    case 'transform_output_invalid':
      return {
        ...common,
        title: '转换结果的格式不匹配',
        guidance: '按节点输出的数据结构重新整理字段和值。'
      };
    case 'output_result_required':
      return {
        ...common,
        title: '还没有设置最终返回内容',
        guidance: '选择要返回的上游结果，或填写固定内容。'
      };
    case 'loop_collection_required':
      return {
        ...common,
        title: '还没有选择要循环处理的数据',
        guidance: '选择一个上游数组，或填写至少一项固定数据。'
      };
    case 'loop_collection_invalid':
      return {
        ...common,
        title: '循环数据不是数组',
        guidance: '重新选择一个数组变量，或先用“数据转换”整理格式。'
      };
    case 'batch_collection_required':
      return {
        ...common,
        title: '还没有选择要批量处理的数据',
        guidance: '选择一个上游数组，或填写至少一项固定数据。'
      };
    case 'batch_collection_invalid':
      return {
        ...common,
        title: '批量数据不是数组',
        guidance: '重新选择一个数组变量，或先用“数据转换”整理格式。'
      };
    case 'tool_loop_calls_required':
      return {
        ...common,
        title: '还没有选择工具调用结果',
        guidance: '选择循环体内模型步骤输出的工具调用数组。'
      };
    case 'tool_loop_calls_invalid':
      return {
        ...common,
        title: '工具调用结果格式不正确',
        guidance: '选择模型步骤输出中的工具调用数组。'
      };
    case 'plugin_required':
      return {
        ...common,
        title: '还没有选择要调用的插件',
        guidance: '选择一个可用的插件、技能或 MCP 操作。'
      };
    case 'plugin_operation_unavailable':
      return {
        ...common,
        title: '当前操作已经不可用',
        guidance: '重新选择这个插件仍然提供的操作。'
      };
    case 'enterprise_configuration_required':
      return {
        ...common,
        title: '企业办公方式还没配置',
        guidance: '按需填写企业连接或 Webhook；只有必要时才选择扩展插件。'
      };
    case 'enterprise_input_required':
      return {
        ...common,
        title: '业务数据还没补全',
        guidance: '在输入映射中补全收件人、正文、文档或表格数据。'
      };
    case 'approval_approver_required':
      return {
        ...common,
        title: '还没有选择审批人',
        guidance: '输入 @ 或姓名，从当前租户通讯录中选择至少一人。'
      };
    case 'knowledge_source_required':
      return {
        ...common,
        title: '还没有选择知识来源',
        guidance: '选择一个已经启用的知识库或检索插件。'
      };
    case 'knowledge_query_required':
      return {
        ...common,
        title: '还没有设置要检索的内容',
        guidance: '选择一个上游文本，或填写这次要检索的内容。'
      };
    case 'knowledge_query_contract_required':
      return {
        ...common,
        title: '知识检索节点配置不完整',
        guidance: '保留一项文本检索查询和一项召回结果输出，或重新添加该节点。'
      };
    case 'agent_required':
      return {
        ...common,
        title: '还没有选择要调用的智能体',
        guidance: '选择一个已发布、当前可用的智能体版本。'
      };
    case 'workflow_required':
      return {
        ...common,
        title: '还没有选择子工作流',
        guidance: '选择一个已发布、当前可用的工作流版本。'
      };
    case 'compensation_workflow_required':
      return {
        ...common,
        title: '补偿工作流还没有绑定固定版本',
        guidance: '为补偿工作流选择一个已发布、当前可用的工作流版本。'
      };
    case 'compensation_workflow_conflict':
      return {
        ...common,
        title: '补偿工作流不能与子工作流相同',
        guidance: '选择另一个工作流作为补偿流程。'
      };
    case 'artifact_required':
      return {
        ...common,
        title: '还没有选择执行服务',
        guidance: '选择一个已经验证并发布的自定义执行服务。'
      };
    case 'memory_query_required':
      return {
        ...common,
        title: '还没有设置要查找的记忆',
        guidance: '选择一个上游文本，或填写这次要查找的内容。'
      };
    case 'memory_recall_limit_invalid':
      return {
        ...common,
        title: '召回数量超出范围',
        guidance: '把召回数量设置为 1–100。'
      };
    case 'memory_message_role_invalid':
      return {
        ...common,
        title: '消息角色不正确',
        guidance: '选择用户、智能体、系统或工具。'
      };
    case 'memory_content_required':
      return {
        ...common,
        title: '还没有设置要保存的内容',
        guidance: '选择一个上游文本，或填写要保存到会话记忆的内容。'
      };
    case 'memory_contract_required':
      return {
        ...common,
        title: '会话记忆还没有准备好',
        guidance: '重新添加该节点，恢复平台管理的会话记忆配置。'
      };
    case 'message_reply_content_required':
      return {
        ...common,
        title: '还没有设置要回复的内容',
        guidance: '选择一个上游文本，或填写这次要回复给用户的内容。'
      };
    case 'message_reply_contract_required':
      return {
        ...common,
        title: '回复消息节点配置不完整',
        guidance: '保留一项文本内容和一项内容回显输出，或重新添加该节点。'
      };
    default:
      return undefined;
  }
}

function unresolvedDependencyPresentation(
  issue: WorkflowValidationIssue,
  nodeKind: NativeNodeKind | undefined,
  common: Pick<WorkflowIssuePresentation, 'technicalDetails'>
): WorkflowIssuePresentation {
  switch (nodeKind) {
    case 'ModelCall':
      return {
        ...common,
        title: '还没有选择模型',
        guidance: '在“使用哪个模型”中选择一个已授权模型。'
      };
    case 'PluginCall':
      return {
        ...common,
        title: '还没有选择要调用的插件',
        guidance: '选择一个可用的插件、技能或 MCP 操作。'
      };
    case 'WebhookCall':
    case 'SendEmail':
    case 'SendMessage':
    case 'DocumentOperation':
    case 'SpreadsheetOperation':
      return {
        ...common,
        title: '企业办公节点尚未配置',
        guidance: '按需选择企业连接或填写节点参数；插件与技能仅作为可选扩展。'
      };
    case 'KnowledgeRetrieve':
      return {
        ...common,
        title: '还没有选择知识来源',
        guidance: '选择一个已经启用的知识库或检索插件。'
      };
    case 'AgentCall':
      return {
        ...common,
        title: '还没有选择要调用的智能体',
        guidance: '选择一个已发布、当前可用的智能体版本。'
      };
    case 'ArtifactExecution':
      return {
        ...common,
        title: '还没有选择执行服务',
        guidance: '选择一个已经验证并发布的自定义执行服务。'
      };
    case 'MemoryRead':
    case 'MemoryWrite':
      return {
        ...common,
        title: '会话记忆还没有准备好',
        guidance: '重新添加该节点，恢复平台管理的会话记忆配置。'
      };
    default:
      return {
        ...common,
        title: '需要先选择可用资源',
        guidance: '展开节点，完成资源选择后再运行。'
      };
  }
}

function configurationPresentation(
  issue: WorkflowValidationIssue,
  nodeKind: NativeNodeKind | undefined,
  common: Pick<WorkflowIssuePresentation, 'technicalDetails'>
): WorkflowIssuePresentation {
  if (nodeKind === 'Prompt') {
    return {
      ...common,
      title: '提示词内容还没填写',
      guidance: '填写要交给后续步骤的内容；需要动态内容时，可以插入上游变量。'
    };
  }
  if (nodeKind === 'ModelCall') {
    if (issue.message.includes('提示词') || issue.message.includes('固定文本')) {
      return {
        ...common,
        title: '还没有告诉模型要处理什么',
        guidance: '选择一个上游内容，或在输入中填写固定内容。'
      };
    }
    return {
      ...common,
      title: '模型步骤的输入还没准备好',
      guidance: '补全任务说明，并确认输入是文本或聊天内容。'
    };
  }
  if (nodeKind === 'Condition' || nodeKind === 'Router') {
    return {
      ...common,
      title: '分支规则还没设置完整',
      guidance: '补全每个分支的条件，并保留一个未匹配时的去向。'
    };
  }
  if (nodeKind === 'Parallel' || nodeKind === 'Join') {
    return {
      ...common,
      title: '多路分支与汇聚还没有配对',
      guidance: '确认分支名称一致，并选择对应的汇聚步骤。'
    };
  }
  if (nodeKind === 'HumanApproval') {
    return {
      ...common,
      title: '人工确认还没设置完整',
      guidance: '选择审批规则，并设置最长等待时间。'
    };
  }
  if (nodeKind === 'Wait' || nodeKind === 'EventReceive') {
    return {
      ...common,
      title: '等待条件还没设置完整',
      guidance: '补全等待内容，并确认最长等待时间有效。'
    };
  }
  return {
    ...common,
    title: '必要设置还没有完成',
    guidance: '展开节点，按字段旁的提示补全必填内容。'
  };
}
