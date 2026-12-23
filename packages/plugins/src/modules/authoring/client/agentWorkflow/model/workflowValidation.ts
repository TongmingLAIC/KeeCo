import type {
  AgentSpec,
  AgentNodeSpec,
  ControlEdge,
  Expression,
  ValueSchema,
  WorkflowGraphSpec,
  WorkflowNodeSpec,
  WorkflowSpec
} from '@keeco/plugins/agents/client/lifecycle';
import {
  isUnsetResponseExpression,
  isUnsetTransformExpression,
  isUnsetValueInputExpression,
  MEMORY_APPEND_REQUEST_SCHEMA_REF,
  MEMORY_APPEND_STATE_SLOT_ID,
  MEMORY_RECALL_REQUEST_SCHEMA_REF,
  MEMORY_RECALL_RESULT_SCHEMA_REF,
  MEMORY_RECALL_STATE_SLOT_ID,
  PROMPT_TEMPLATE_PLACEHOLDER,
  JOIN_SOURCE_UNRESOLVED_REFERENCE
} from './agentDraftFactory';
import { controlInputPorts, controlOutputPorts, structuredJoinBranchNames } from './workflowPorts';

export type WorkflowValidationSeverity = 'error' | 'warning';

export type AgentValidationReason =
  | 'model_required'
  | 'instructions_required'
  | 'turn_limit_invalid'
  | 'input_contract_invalid'
  | 'plugin_unavailable'
  | 'plugin_invalid'
  | 'plugin_duplicate';

export type WorkflowValidationReason =
  | 'prompt_template_required'
  | 'model_required'
  | 'model_input_required'
  | 'decision_predicate_required'
  | 'transform_expression_required'
  | 'transform_output_invalid'
  | 'text_input_required'
  | 'text_input_invalid'
  | 'text_args_invalid'
  | 'text_output_invalid'
  | 'json_input_required'
  | 'json_input_invalid'
  | 'json_output_invalid'
  | 'json_schema_invalid'
  | 'output_result_required'
  | 'loop_collection_required'
  | 'loop_collection_invalid'
  | 'batch_collection_required'
  | 'batch_collection_invalid'
  | 'loop_aggregation_schema_invalid'
  | 'batch_aggregation_schema_invalid'
  | 'tool_loop_calls_required'
  | 'tool_loop_calls_invalid'
  | 'plugin_required'
  | 'plugin_operation_unavailable'
  | 'enterprise_configuration_required'
  | 'enterprise_input_required'
  | 'approval_approver_required'
  | 'knowledge_source_required'
  | 'knowledge_query_required'
  | 'knowledge_query_contract_required'
  | 'agent_required'
  | 'workflow_required'
  | 'compensation_workflow_required'
  | 'compensation_workflow_conflict'
  | 'artifact_required'
  | 'memory_query_required'
  | 'memory_recall_limit_invalid'
  | 'memory_message_role_invalid'
  | 'memory_content_required'
  | 'memory_contract_required'
  | 'message_reply_contract_required'
  | 'message_reply_content_required'
  | 'question_text_required'
  | 'join_merge_source_required';

const CONTROL_NODES_WITHOUT_DATA_OUTPUTS: ReadonlySet<WorkflowNodeSpec['kind']> = new Set([
  'Condition',
  'Router',
  'Parallel',
  'HumanApproval',
  'Wait',
  'Schedule',
  'EventReceive',
  'Question',
  'Checkpoint',
  'Compensate',
  'ToolLoop',
  'Break',
  'Continue'
]);

export type AuthoringValidationCode =
  | 'duplicate_node_id'
  | 'duplicate_edge'
  | 'entry_node_missing'
  | 'missing_node'
  | 'invalid_control_port'
  | 'variable_out_of_scope'
  | 'variable_not_found'
  | 'expression_invalid'
  | 'schema_not_found'
  | 'type_mismatch'
  | 'configuration_mismatch'
  | 'incomplete_control_flow'
  | 'dead_end_node'
  | 'unreachable_node'
  | 'unresolved_dependency';

interface AuthoringValidationIssue<Reason extends string> {
  code: AuthoringValidationCode;
  severity: WorkflowValidationSeverity;
  path: string;
  message: string;
  /**
   * Stable product meaning for actionable authoring issues. `message` and
   * `path` remain diagnostic facts; product copy must not infer intent by
   * parsing those technical strings.
   */
  reason?: Reason;
  nodeId?: string;
  edgeIndex?: number;
}

export type WorkflowValidationIssue = AuthoringValidationIssue<WorkflowValidationReason>;

export type AgentValidationIssue = AuthoringValidationIssue<AgentValidationReason>;

export interface WorkflowValidationResult {
  valid: boolean;
  issues: WorkflowValidationIssue[];
  stats: {
    nodes: number;
    edges: number;
  };
}

export interface AgentValidationResult {
  valid: boolean;
  issues: AgentValidationIssue[];
  stats: {
    nodes: number;
    edges: number;
  };
}

const REMOVABLE_WORKFLOW_EDGE_ISSUE_CODES: ReadonlySet<WorkflowValidationIssue['code']> = new Set([
  'duplicate_edge',
  'missing_node',
  'invalid_control_port'
]);

export function isUnsetDecisionPredicate(expression: Expression) {
  return (
    expression.kind === 'literal' &&
    expression.literal.value.kind === 'boolean' &&
    expression.literal.value.boolean === false
  );
}

export function isRemovableWorkflowEdgeIssue(
  issue: WorkflowValidationIssue
): issue is WorkflowValidationIssue & { edgeIndex: number } {
  return (
    issue.edgeIndex !== undefined &&
    Number.isSafeInteger(issue.edgeIndex) &&
    issue.edgeIndex >= 0 &&
    REMOVABLE_WORKFLOW_EDGE_ISSUE_CODES.has(issue.code)
  );
}

export function workflowIssueTargetNodeId(
  spec: WorkflowSpec,
  issue: WorkflowValidationIssue
): string | undefined {
  const nodeIds = new Set(spec.graph.nodes.map(({ id }) => id));
  if (issue.nodeId && nodeIds.has(issue.nodeId)) return issue.nodeId;
  if (issue.edgeIndex === undefined) return undefined;
  const edge = spec.graph.controlEdges[issue.edgeIndex];
  if (!edge) return undefined;
  if (nodeIds.has(edge.from.nodeId)) return edge.from.nodeId;
  if (nodeIds.has(edge.to.nodeId)) return edge.to.nodeId;
  return undefined;
}

export function validateWorkflowGraph(graph: WorkflowGraphSpec): WorkflowValidationResult {
  const issues: WorkflowValidationIssue[] = [];
  const nodeByID = new Map<string, WorkflowNodeSpec>();
  const nodeIndexByID = new Map<string, number>();
  const schemaByRef = new Map<string, ValueSchema>(
    graph.schemas.map(({ name, schema }) => [`#/schemas/${name}`, schema] as const)
  );

  graph.nodes.forEach((node, index) => {
    if (nodeByID.has(node.id)) {
      issues.push({
        code: 'duplicate_node_id',
        severity: 'error',
        path: `graph.nodes[${index}].id`,
        nodeId: node.id,
        message: `节点 ID “${node.id}” 重复。`
      });
      return;
    }
    nodeByID.set(node.id, node);
    nodeIndexByID.set(node.id, index);
  });

  if (!nodeByID.has(graph.entryNodeId)) {
    issues.push({
      code: 'entry_node_missing',
      severity: 'error',
      path: 'graph.entryNodeId',
      nodeId: graph.entryNodeId,
      message: `入口节点 “${graph.entryNodeId}” 不存在。`
    });
  }

  const edgeKeys = new Set<string>();
  const incoming = new Map<string, Set<string>>();
  const incomingPortCounts = new Map<string, number>();
  const outgoingPortCounts = new Map<string, number>();
  graph.controlEdges.forEach((edge, index) => {
    const sourceEndpoint = controlEndpointKey(edge.from.nodeId, edge.from.port);
    const targetEndpoint = controlEndpointKey(edge.to.nodeId, edge.to.port);
    outgoingPortCounts.set(sourceEndpoint, (outgoingPortCounts.get(sourceEndpoint) ?? 0) + 1);
    incomingPortCounts.set(targetEndpoint, (incomingPortCounts.get(targetEndpoint) ?? 0) + 1);
    const edgeKey = controlEdgeKey(edge);
    if (edgeKeys.has(edgeKey)) {
      issues.push({
        code: 'duplicate_edge',
        severity: 'error',
        path: `graph.controlEdges[${index}]`,
        edgeIndex: index,
        message: '存在重复连线。'
      });
    } else {
      edgeKeys.add(edgeKey);
    }

    const source = nodeByID.get(edge.from.nodeId);
    const target = nodeByID.get(edge.to.nodeId);
    if (!source) {
      issues.push({
        code: 'missing_node',
        severity: 'error',
        path: `graph.controlEdges[${index}].from.nodeId`,
        edgeIndex: index,
        nodeId: edge.from.nodeId,
        message: `连线起点 “${edge.from.nodeId}” 不存在。`
      });
    } else if (!new Set(controlOutputPorts(source)).has(edge.from.port)) {
      issues.push({
        code: 'invalid_control_port',
        severity: 'error',
        path: `graph.controlEdges[${index}].from.port`,
        edgeIndex: index,
        nodeId: source.id,
        message: `节点 “${source.id}” 没有控制输出端口 “${edge.from.port}”。`
      });
    }
    if (!target) {
      issues.push({
        code: 'missing_node',
        severity: 'error',
        path: `graph.controlEdges[${index}].to.nodeId`,
        edgeIndex: index,
        nodeId: edge.to.nodeId,
        message: `连线终点 “${edge.to.nodeId}” 不存在。`
      });
    } else if (!new Set(controlInputPorts(target)).has(edge.to.port)) {
      issues.push({
        code: 'invalid_control_port',
        severity: 'error',
        path: `graph.controlEdges[${index}].to.port`,
        edgeIndex: index,
        nodeId: target.id,
        message: `节点 “${target.id}” 没有控制输入端口 “${edge.to.port}”。`
      });
    }
    if (
      source &&
      target &&
      !(
        (target.kind === 'Loop' || target.kind === 'ToolLoop' || target.kind === 'Batch') &&
        edge.to.port === 'continue'
      )
    ) {
      const predecessors = incoming.get(target.id) ?? new Set<string>();
      predecessors.add(source.id);
      incoming.set(target.id, predecessors);
    }
  });

  graph.nodes.forEach((node, nodeIndex) => {
    for (const port of controlOutputPorts(node)) {
      const count = outgoingPortCounts.get(controlEndpointKey(node.id, port)) ?? 0;
      if (count === 1) continue;
      issues.push({
        code: 'incomplete_control_flow',
        severity: 'error',
        path: `graph.nodes[${nodeIndex}].controlOutputs.${port}`,
        nodeId: node.id,
        message:
          count === 0
            ? `出口“${controlPortDisplayName(port)}”尚未连线。`
            : `出口“${controlPortDisplayName(port)}”连接了多条路径；请改用多路分支节点。`
      });
    }
    if (node.kind === 'Loop' || node.kind === 'ToolLoop' || node.kind === 'Batch') {
      const count = incomingPortCounts.get(controlEndpointKey(node.id, 'continue')) ?? 0;
      if (count !== 1) {
        issues.push({
          code: 'incomplete_control_flow',
          severity: 'error',
          path: `graph.nodes[${nodeIndex}].controlInputs.continue`,
          nodeId: node.id,
          message: '循环体必须通过“继续”入口返回循环节点。'
        });
      }
    }
    if (node.kind === 'Join') {
      for (const port of controlInputPorts(node)) {
        const count = incomingPortCounts.get(controlEndpointKey(node.id, port)) ?? 0;
        if (count === 1) continue;
        issues.push({
          code: 'incomplete_control_flow',
          severity: 'error',
          path: `graph.nodes[${nodeIndex}].controlInputs.${port}`,
          nodeId: node.id,
          message: `汇聚入口“${controlPortDisplayName(port)}”必须连接一条分支路径。`
        });
      }
    }
  });

  const dominators = computeDominators(graph.entryNodeId, nodeByID, incoming);
  const continuationLoopBodies = new Map(
    graph.nodes
      .filter(({ kind }) => kind === 'Loop' || kind === 'ToolLoop' || kind === 'Batch')
      .map((node) => [node.id, loopBodyNodeIds(node.id, graph.controlEdges)] as const)
  );
  const loopBodies = new Map(
    [...continuationLoopBodies].filter(
      ([nodeId]) => nodeByID.get(nodeId)?.kind === 'Loop' || nodeByID.get(nodeId)?.kind === 'Batch'
    )
  );
  // Comparing nested loop bodies needs every bounded continuation edge removed,
  // not just the target loop's own: an edge into an outer loop's continue input
  // would otherwise pull that loop node into the inner body and invert which
  // loop is innermost for a Continue placement check.
  const loopBodyEdges = graph.controlEdges.filter(({ to }) => {
    const target = nodeByID.get(to.nodeId);
    return !(
      target &&
      (target.kind === 'Loop' || target.kind === 'ToolLoop' || target.kind === 'Batch') &&
      to.port === 'continue'
    );
  });
  const nestedLoopBodies = new Map(
    graph.nodes
      .filter(({ kind }) => kind === 'Loop' || kind === 'Batch')
      .map((loop) => [loop.id, loopBodyNodeIds(loop.id, loopBodyEdges)] as const)
  );
  const localsByNode = inferLoopLocals(graph, nodeByID, schemaByRef, loopBodies);
  graph.nodes.forEach((node, nodeIndex) => {
    const locals = localsByNode.get(node.id) ?? new Map<string, ValueSchema>();
    const validateReferences = (references: readonly string[], path: string) => {
      let invalid = false;
      for (const reference of references) {
        const [sourceID = '', ...localPath] = reference.split('.');
        const local = locals.get(sourceID);
        if (local) {
          if (!selectSchemaPath(local, localPath)) {
            invalid = true;
            issues.push({
              code: 'variable_not_found',
              severity: 'error',
              path,
              nodeId: node.id,
              message: `局部变量引用 “${reference}” 找不到对应嵌套字段。`
            });
          }
          continue;
        }
        const source = nodeByID.get(sourceID);
        if (!source || sourceID === node.id) {
          invalid = true;
          issues.push({
            code: 'variable_out_of_scope',
            severity: 'error',
            path,
            nodeId: node.id,
            message: `变量引用 “${reference}” 不在节点 “${node.id}” 的上游作用域内。`
          });
          continue;
        }
        const sourceIsToolLoopBodyOutput =
          node.kind === 'ToolLoop' && continuationLoopBodies.get(node.id)?.has(sourceID);
        const sourceIsUnavailableLoopAggregate =
          (source.kind === 'Loop' || source.kind === 'Batch') &&
          loopBodies.get(source.id)?.has(node.id);
        if (
          (!dominators.get(node.id)?.has(sourceID) && !sourceIsToolLoopBodyOutput) ||
          sourceIsUnavailableLoopAggregate
        ) {
          invalid = true;
          issues.push({
            code: 'variable_out_of_scope',
            severity: 'error',
            path,
            nodeId: node.id,
            message: `变量引用 “${reference}” 不在节点 “${node.id}” 的上游作用域内。`
          });
          continue;
        }
        if (!schemaForReference(reference, source, schemaByRef)) {
          invalid = true;
          issues.push({
            code: 'variable_not_found',
            severity: 'error',
            path,
            nodeId: node.id,
            message: `变量引用 “${reference}” 找不到对应输出或嵌套字段。`
          });
        }
      }
      return invalid;
    };

    node.inputs.forEach((input, inputIndex) => {
      const inputPath = `graph.nodes[${nodeIndex}].inputs[${inputIndex}]`;
      const expectedSchema = schemaByRef.get(input.schemaRef);
      if (!expectedSchema) {
        issues.push({
          code: 'schema_not_found',
          severity: 'error',
          path: `${inputPath}.schemaRef`,
          nodeId: node.id,
          message: `输入 Schema “${input.schemaRef}” 未在工作流中声明。`
        });
      }
      const referenceInvalid = validateReferences(
        expressionReferences(input.expression),
        `${inputPath}.expression`
      );
      if (!referenceInvalid && expectedSchema) {
        const actualSchema = inferExpressionSchema(input.expression, nodeByID, schemaByRef, locals);
        if (actualSchema && !schemaAssignable(actualSchema, expectedSchema)) {
          issues.push({
            code: 'type_mismatch',
            severity: 'error',
            path: `${inputPath}.expression`,
            nodeId: node.id,
            message: `输入 “${input.name}” 的表达式类型与 ${input.schemaRef} 不一致。`
          });
        }
      }
    });
    if (node.kind === 'Prompt') {
      const path = `graph.nodes[${nodeIndex}].config.prompt.template`;
      const references = promptTemplateReferences(node.config.prompt.template);
      if (!references) {
        issues.push({
          code: 'expression_invalid',
          severity: 'error',
          path,
          nodeId: node.id,
          message: '提示词变量格式无效，请使用 {{ 节点.输出.字段 }}。'
        });
      } else {
        validateReferences(references, path);
      }
    }
    if (node.kind === 'Transform') {
      const path = `graph.nodes[${nodeIndex}].config.transform.expression`;
      const expression = node.config.transform.expression;
      if (isUnsetTransformExpression(expression)) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path,
          nodeId: node.id,
          message: '请选择上游内容并设置这一步要输出的转换结果。',
          reason: 'transform_expression_required'
        });
      } else {
        const referenceInvalid = validateReferences(expressionReferences(expression), path);
        const outputSchema = node.outputs[0]
          ? schemaByRef.get(node.outputs[0].schemaRef)
          : undefined;
        if (!referenceInvalid && outputSchema) {
          const resultSchema = inferExpressionSchema(expression, nodeByID, schemaByRef, locals);
          if (!resultSchema || !schemaAssignable(resultSchema, outputSchema)) {
            issues.push({
              code: 'type_mismatch',
              severity: 'error',
              path,
              nodeId: node.id,
              message: '转换结果与节点声明的输出数据结构不一致。',
              reason: 'transform_output_invalid'
            });
          }
        }
      }
    }
    if (node.kind === 'Text') {
      const path = `graph.nodes[${nodeIndex}].config.text.input`;
      const text = node.config.text;
      if (isUnsetValueInputExpression(text.input)) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path,
          nodeId: node.id,
          message: '请选择要处理的文本内容。',
          reason: 'text_input_required'
        });
      } else {
        const referenceInvalid = validateReferences(expressionReferences(text.input), path);
        const outputSchema = node.outputs[0]
          ? schemaByRef.get(node.outputs[0].schemaRef)
          : undefined;
        if (!referenceInvalid) {
          // Typing mirrors the backend contract: join consumes a string array,
          // split produces one, everything else stays string to string.
          const inputSchema = inferExpressionSchema(text.input, nodeByID, schemaByRef, locals);
          const inputMismatch =
            text.op === 'join'
              ? !inputSchema || inputSchema.type !== 'array' || inputSchema.items?.type !== 'string'
              : !inputSchema || inputSchema.type !== 'string';
          if (inputMismatch) {
            issues.push({
              code: 'type_mismatch',
              severity: 'error',
              path,
              nodeId: node.id,
              message:
                text.op === 'join' ? '「合并」需要文本数组作为输入。' : '该处理方式需要文本输入。',
              reason: 'text_input_invalid'
            });
          }
          if (outputSchema) {
            const outputMismatch =
              text.op === 'split'
                ? outputSchema.type !== 'array' || outputSchema.items?.type !== 'string'
                : outputSchema.type !== 'string';
            if (outputMismatch) {
              issues.push({
                code: 'type_mismatch',
                severity: 'error',
                path,
                nodeId: node.id,
                message:
                  text.op === 'split'
                    ? '「拆分」的输出需要是文本数组。'
                    : '该处理方式的输出需要是文本。',
                reason: 'text_output_invalid'
              });
            }
          }
        }
      }
      const argsInvalid =
        (text.separator !== undefined && text.op !== 'split' && text.op !== 'join') ||
        ((text.oldValue !== undefined || text.newValue !== undefined) && text.op !== 'replace') ||
        (text.op === 'replace' && (text.oldValue ?? '') === '') ||
        ((text.pattern !== undefined || text.flags !== undefined) && text.op !== 'regexExtract') ||
        (text.op === 'regexExtract' && (text.pattern ?? '') === '');
      if (argsInvalid) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path: `graph.nodes[${nodeIndex}].config.text`,
          nodeId: node.id,
          message: '文本处理参数与所选处理方式不匹配。',
          reason: 'text_args_invalid'
        });
      }
    }
    if (node.kind === 'Json') {
      const path = `graph.nodes[${nodeIndex}].config.json.input`;
      const json = node.config.json;
      if (isUnsetValueInputExpression(json.input)) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path,
          nodeId: node.id,
          message: '请选择要处理的输入内容。',
          reason: 'json_input_required'
        });
      } else {
        const referenceInvalid = validateReferences(expressionReferences(json.input), path);
        const outputSchema = node.outputs[0]
          ? schemaByRef.get(node.outputs[0].schemaRef)
          : undefined;
        if (!referenceInvalid) {
          if (json.op === 'parse') {
            const inputSchema = inferExpressionSchema(json.input, nodeByID, schemaByRef, locals);
            if (!inputSchema || inputSchema.type !== 'string') {
              issues.push({
                code: 'type_mismatch',
                severity: 'error',
                path,
                nodeId: node.id,
                message: '「解析」需要 JSON 文本输入。',
                reason: 'json_input_invalid'
              });
            }
            if (!json.schema || (outputSchema && !schemaAssignable(json.schema, outputSchema))) {
              issues.push({
                code: 'type_mismatch',
                severity: 'error',
                path: `graph.nodes[${nodeIndex}].config.json.schema`,
                nodeId: node.id,
                message: '解析后的数据结构与节点声明的输出不一致。',
                reason: 'json_schema_invalid'
              });
            }
          } else if (outputSchema && outputSchema.type !== 'string') {
            issues.push({
              code: 'type_mismatch',
              severity: 'error',
              path,
              nodeId: node.id,
              message: '「序列化」的输出需要是文本。',
              reason: 'json_output_invalid'
            });
          }
        }
      }
    }
    if (node.kind === 'Loop' || node.kind === 'Batch') {
      const configKey = node.kind === 'Loop' ? 'loop' : 'batch';
      const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
      const kindLabel = node.kind === 'Loop' ? '循环' : '批量';
      const path = `graph.nodes[${nodeIndex}].config.${configKey}.collection`;
      const expression = config.collection;
      if (expression.kind === 'array' && expression.array.items.length === 0) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path,
          nodeId: node.id,
          message: `请选择要${kindLabel === '批量' ? '分批' : '逐项'}处理的上游数组，或填写至少一项固定数据。`,
          reason: node.kind === 'Loop' ? 'loop_collection_required' : 'batch_collection_required'
        });
      } else {
        const referenceInvalid = validateReferences(expressionReferences(expression), path);
        if (!referenceInvalid) {
          const schema = inferExpressionSchema(expression, nodeByID, schemaByRef, locals);
          if (!schema || schema.type !== 'array') {
            issues.push({
              code: 'type_mismatch',
              severity: 'error',
              path,
              nodeId: node.id,
              message: `${kindLabel}需要一个数组作为待处理数据。`,
              reason: node.kind === 'Loop' ? 'loop_collection_invalid' : 'batch_collection_invalid'
            });
          }
        }
      }
      for (const [aggregationIndex, aggregation] of config.aggregations.entries()) {
        // Mode-aware schema shaping mirrors the backend compile-time check:
        // each mode reduces per-iteration values into a different output shape.
        const [sourceNodeID, sourceOutputName] = aggregation.sourceReference.split('.');
        const sourceOutput = sourceNodeID
          ? nodeByID.get(sourceNodeID)?.outputs.find(({ name }) => name === sourceOutputName)
          : undefined;
        const sourceSchema = sourceOutput ? schemaByRef.get(sourceOutput.schemaRef) : undefined;
        const outputSchemaRef = node.outputs.find(
          ({ name }) => name === aggregation.outputName
        )?.schemaRef;
        const outputSchema = outputSchemaRef ? schemaByRef.get(outputSchemaRef) : undefined;
        if (!sourceSchema || !outputSchema) continue;
        const numeric = (type: ValueSchema['type']) => type === 'integer' || type === 'number';
        let mismatch: string | undefined;
        if (aggregation.mode === 'join') {
          mismatch =
            sourceSchema.type !== 'string' || outputSchema.type !== 'string'
              ? '「拼接为文本」聚合需要文本类型的来源输出与聚合输出。'
              : undefined;
        } else if (aggregation.mode === 'sum') {
          mismatch =
            !numeric(sourceSchema.type) || !numeric(outputSchema.type)
              ? '「求和」聚合需要数字类型的来源输出与聚合输出。'
              : !schemaAssignable(sourceSchema, outputSchema)
                ? '「求和」聚合的输出需能容纳求和结果。'
                : undefined;
        } else if (aggregation.mode === 'last') {
          mismatch = !schemaAssignable(sourceSchema, outputSchema)
            ? '「取末次值」聚合的输出需与来源输出使用同一数据结构。'
            : undefined;
        } else if (aggregation.mode === 'concat') {
          mismatch =
            sourceSchema.type !== 'array' ||
            !sourceSchema.items ||
            outputSchema.type !== 'array' ||
            !outputSchema.items ||
            !schemaAssignable(sourceSchema.items, outputSchema.items)
              ? '「合并数组」聚合需要数组类型的来源输出与同元素的数组输出。'
              : undefined;
        } else {
          mismatch =
            outputSchema.type !== 'array' ||
            !outputSchema.items ||
            !schemaAssignable(sourceSchema, outputSchema.items)
              ? '「收集为数组」聚合的输出需要是来源输出组成的数组。'
              : undefined;
        }
        if (mismatch) {
          issues.push({
            code: 'type_mismatch',
            severity: 'error',
            path: `graph.nodes[${nodeIndex}].config.${configKey}.aggregations[${aggregationIndex}]`,
            nodeId: node.id,
            message: mismatch,
            reason:
              node.kind === 'Loop'
                ? 'loop_aggregation_schema_invalid'
                : 'batch_aggregation_schema_invalid'
          });
        }
      }
    }
    if (node.kind === 'ToolLoop') {
      const path = `graph.nodes[${nodeIndex}].config.toolLoop.toolCalls`;
      const expression = node.config.toolLoop.toolCalls;
      if (expression.kind === 'array' && expression.array.items.length === 0) {
        issues.push({
          code: 'expression_invalid',
          severity: 'error',
          path,
          nodeId: node.id,
          message: '请选择循环体内模型节点输出的工具调用变量。',
          reason: 'tool_loop_calls_required'
        });
      } else {
        const referenceInvalid = validateReferences(expressionReferences(expression), path);
        if (!referenceInvalid) {
          const schema = inferExpressionSchema(expression, nodeByID, schemaByRef, locals);
          if (!schema || schema.type !== 'array') {
            issues.push({
              code: 'type_mismatch',
              severity: 'error',
              path,
              nodeId: node.id,
              message: '工具循环需要一个工具调用数组。',
              reason: 'tool_loop_calls_invalid'
            });
          }
        }
      }
    }
    if (node.kind === 'VariableAggregator') {
      const groups = node.config.variableAggregator.groups;
      const groupsPath = `graph.nodes[${nodeIndex}].config.variableAggregator.groups`;
      const declaredOutputs = new Set(node.outputs.map(({ name }) => name));
      const groupedOutputs = new Set<string>();
      groups.forEach((group, groupIndex) => {
        const groupPath = `${groupsPath}[${groupIndex}]`;
        groupedOutputs.add(group.outputName);
        if (!declaredOutputs.has(group.outputName)) {
          issues.push({
            code: 'configuration_mismatch',
            severity: 'error',
            path: `${groupPath}.outputName`,
            nodeId: node.id,
            message: `聚合分组 “${group.outputName}” 未绑定已声明的数据输出。`
          });
        }
        validateReferences(group.sources, `${groupPath}.sources`);
      });
      node.outputs.forEach((output, outputIndex) => {
        if (groupedOutputs.has(output.name)) return;
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path: `graph.nodes[${nodeIndex}].outputs[${outputIndex}]`,
          nodeId: node.id,
          message: `输出 “${output.name}” 缺少对应的聚合分组。`
        });
      });
    }
    if (node.kind === 'Break') {
      const insideLoopBody = [...loopBodies.values()].some((body) => body.has(node.id));
      if (!insideLoopBody) {
        issues.push({
          code: 'variable_out_of_scope',
          severity: 'error',
          path: `graph.nodes[${nodeIndex}]`,
          nodeId: node.id,
          message: '「终止循环」必须放在某个循环的循环体内部。'
        });
      }
    }
    if (node.kind === 'Continue') {
      const owners = [...loopBodies.entries()]
        .filter(([, body]) => body.has(node.id))
        .map(([loopId]) => loopId);
      if (owners.length === 0) {
        issues.push({
          code: 'variable_out_of_scope',
          severity: 'error',
          path: `graph.nodes[${nodeIndex}]`,
          nodeId: node.id,
          message: '「跳过本轮」必须放在某个循环的循环体内部。'
        });
      } else {
        let innermost = owners[0]!;
        for (const candidate of owners.slice(1)) {
          if (nestedLoopBodies.get(innermost)?.has(candidate)) innermost = candidate;
        }
        const outgoing = graph.controlEdges.filter(({ from }) => from.nodeId === node.id);
        if (
          outgoing.length !== 1 ||
          outgoing[0]!.from.port !== 'success' ||
          outgoing[0]!.to.nodeId !== innermost ||
          outgoing[0]!.to.port !== 'continue'
        ) {
          issues.push({
            code: 'variable_out_of_scope',
            severity: 'error',
            path: `graph.nodes[${nodeIndex}].controlOutputs.success`,
            nodeId: node.id,
            message: '「跳过本轮」的唯一出线必须接回所在循环的「继续」入口。'
          });
        }
      }
    }
    node.outputs.forEach((output, outputIndex) => {
      if (schemaByRef.has(output.schemaRef)) return;
      issues.push({
        code: 'schema_not_found',
        severity: 'error',
        path: `graph.nodes[${nodeIndex}].outputs[${outputIndex}].schemaRef`,
        nodeId: node.id,
        message: `输出 Schema “${output.schemaRef}” 未在工作流中声明。`
      });
    });
  });

  return {
    valid: issues.every(({ severity }) => severity !== 'error'),
    issues,
    stats: {
      nodes: graph.nodes.length,
      edges: graph.controlEdges.length
    }
  };
}

export function validateWorkflowSpecDraft(spec: WorkflowSpec): WorkflowValidationResult {
  const result = validateWorkflowGraph(spec.graph);
  const issues = [...result.issues];
  spec.triggerContract.triggers.forEach((trigger, index) => {
    if (trigger.kind !== 'schedule') return;
    issues.push({
      code: 'configuration_mismatch',
      severity: 'error',
      path: `triggerContract.triggers[${index}]`,
      message: '当前运行时暂不支持定时触发，请移除此配置后再生成可运行版本。'
    });
  });
  const outgoing = new Map<string, Set<string>>();
  spec.graph.controlEdges.forEach(({ from, to }) => {
    const targets = outgoing.get(from.nodeId) ?? new Set<string>();
    targets.add(to.nodeId);
    outgoing.set(from.nodeId, targets);
  });
  const reachable = new Set<string>();
  const pending = [spec.graph.entryNodeId];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || reachable.has(current)) continue;
    reachable.add(current);
    for (const target of outgoing.get(current) ?? []) pending.push(target);
  }
  const predecessors = new Map<string, Set<string>>();
  spec.graph.controlEdges.forEach(({ from, to }) => {
    const sources = predecessors.get(to.nodeId) ?? new Set<string>();
    sources.add(from.nodeId);
    predecessors.set(to.nodeId, sources);
  });
  const canReachEnd = new Set<string>();
  const reversePending = spec.graph.nodes.filter(({ kind }) => kind === 'End').map(({ id }) => id);
  while (reversePending.length > 0) {
    const current = reversePending.pop();
    if (!current || canReachEnd.has(current)) continue;
    canReachEnd.add(current);
    for (const source of predecessors.get(current) ?? []) reversePending.push(source);
  }

  const dependencies = new Map(
    spec.dependencyRequirements.map((dependency) => [dependency.id, dependency.kind])
  );
  const bindings = new Map(spec.pluginBindings.map((binding) => [binding.id, binding]));
  const stateSlots = new Map(spec.stateContract.slots.map((slot) => [slot.id, slot]));
  const nodeByID = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  spec.graph.nodes.forEach((node, index) => {
    const nodePath = `graph.nodes[${index}]`;
    if (!reachable.has(node.id)) {
      issues.push({
        code: 'unreachable_node',
        severity: 'error',
        path: nodePath,
        nodeId: node.id,
        message: `节点 “${node.id}” 无法从工作流入口到达。`
      });
    } else if (node.kind !== 'End' && !canReachEnd.has(node.id)) {
      issues.push({
        code: 'dead_end_node',
        severity: 'error',
        path: nodePath,
        nodeId: node.id,
        message: `节点 “${node.id}” 之后没有可到达的结束节点。请补全连线。`
      });
    }
    for (const unresolved of unresolvedNodeReferences(
      node,
      nodePath,
      dependencies,
      bindings,
      new Set(stateSlots.keys()),
      nodeByID
    )) {
      issues.push({
        code: 'unresolved_dependency',
        severity: 'error',
        path: unresolved.path,
        nodeId: node.id,
        message: unresolved.message,
        ...(unresolved.reason ? { reason: unresolved.reason } : {})
      });
    }
    if (node.kind === 'Join') {
      node.config.join.merges.forEach((merge, mergeIndex) => {
        merge.sources.forEach((source, sourceIndex) => {
          const sourcePath = `${nodePath}.config.join.merges[${mergeIndex}].sources[${sourceIndex}]`;
          if (
            source.sourceReference === JOIN_SOURCE_UNRESOLVED_REFERENCE ||
            source.sourceReference.trim() === ''
          ) {
            issues.push({
              code: 'configuration_mismatch',
              severity: 'error',
              path: `${sourcePath}.sourceReference`,
              nodeId: node.id,
              message: '请填写分支内节点的输出引用，例如 prompt.text。',
              reason: 'join_merge_source_required'
            });
            return;
          }
          if (!node.config.join.branches.includes(source.branch)) {
            issues.push({
              code: 'configuration_mismatch',
              severity: 'error',
              path: `${sourcePath}.branch`,
              nodeId: node.id,
              message: '来源分支不在当前汇聚节点的分支列表中。'
            });
          }
          const [sourceNodeId, sourceOutputName] = source.sourceReference.split('.');
          const sourceNode = nodeByID.get(sourceNodeId ?? '');
          if (
            !sourceNode ||
            !sourceOutputName ||
            !sourceNode.outputs.some(({ name }) => name === sourceOutputName)
          ) {
            issues.push({
              code: 'expression_invalid',
              severity: 'error',
              path: `${sourcePath}.sourceReference`,
              nodeId: node.id,
              message: '来源引用的节点或输出不存在。'
            });
          }
        });
      });
    }
    for (const mismatch of [
      ...nodeConfigurationIssues(node, nodePath),
      ...nodeDataContractIssues(node, nodePath, stateSlots)
    ]) {
      issues.push({
        code: 'configuration_mismatch',
        severity: 'error',
        path: mismatch.path,
        nodeId: node.id,
        message: mismatch.message,
        ...(mismatch.reason ? { reason: mismatch.reason } : {})
      });
    }
    if (node.kind === 'End') {
      if (node.inputs.length !== 1) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path: `${nodePath}.inputs`,
          nodeId: node.id,
          message: '结束节点必须恰好绑定一个工作流输出值。',
          reason: 'output_result_required'
        });
      } else if (node.inputs[0]!.schemaRef !== spec.interface.outputSchemaRef) {
        issues.push({
          code: 'type_mismatch',
          severity: 'error',
          path: `${nodePath}.inputs[0].schemaRef`,
          nodeId: node.id,
          message: `结束节点必须使用工作流输出数据结构 ${spec.interface.outputSchemaRef}。`,
          reason: 'output_result_required'
        });
      }
      if (node.outputs.length !== 0) {
        issues.push({
          code: 'configuration_mismatch',
          severity: 'error',
          path: `${nodePath}.outputs`,
          nodeId: node.id,
          message: '结束节点不能声明额外输出端口。',
          reason: 'output_result_required'
        });
      }
    }
  });

  return {
    ...result,
    valid: issues.every(({ severity }) => severity !== 'error'),
    issues
  };
}

export function validateAgentSpecDraft(spec: AgentSpec): AgentValidationResult {
  const issues: AgentValidationIssue[] = [];
  const addIssue = (
    code: AgentValidationIssue['code'],
    path: string,
    message: string,
    nodeId?: string,
    reason?: AgentValidationReason
  ) => {
    issues.push({
      code,
      severity: 'error',
      path,
      message,
      ...(nodeId ? { nodeId } : {}),
      ...(reason ? { reason } : {})
    });
  };
  spec.triggerContract.triggers.forEach((trigger, index) => {
    if (trigger.kind !== 'schedule') return;
    addIssue(
      'configuration_mismatch',
      `triggerContract.triggers[${index}]`,
      '当前运行时暂不支持定时触发，请移除此配置后再生成可运行版本。'
    );
  });
  const nodeById = new Map<string, AgentNodeSpec>();
  spec.graph.nodes.forEach((node, index) => {
    if (nodeById.has(node.id)) {
      addIssue(
        'duplicate_node_id',
        `graph.nodes[${index}].id`,
        `节点 ID “${node.id}” 重复。`,
        node.id
      );
      return;
    }
    nodeById.set(node.id, node);
  });

  const starts = spec.graph.nodes.filter(
    (node): node is Extract<AgentNodeSpec, { kind: 'Start' }> => node.kind === 'Start'
  );
  const steps = spec.graph.nodes.filter(
    (node): node is Extract<AgentNodeSpec, { kind: 'AgentStep' }> => node.kind === 'AgentStep'
  );
  const outputs = spec.graph.nodes.filter(
    (node): node is Extract<AgentNodeSpec, { kind: 'Output' }> => node.kind === 'Output'
  );
  const ends = spec.graph.nodes.filter(
    (node): node is Extract<AgentNodeSpec, { kind: 'End' }> => node.kind === 'End'
  );
  if (starts.length !== 1) {
    addIssue('configuration_mismatch', 'graph.nodes', '智能体必须且只能包含一个开始节点。');
  }
  if (steps.length !== 1) {
    addIssue('configuration_mismatch', 'graph.nodes', '智能体必须且只能包含一个智能体执行节点。');
  }
  if (outputs.length > 1) {
    addIssue('configuration_mismatch', 'graph.nodes', '智能体最多包含一个输出节点。');
  }
  if (ends.length !== 1) {
    addIssue('configuration_mismatch', 'graph.nodes', '智能体必须且只能包含一个结束节点。');
  }

  const start = starts[0];
  const step = steps[0];
  const output = outputs[0];
  const end = ends[0];
  if (start && spec.graph.entryNodeId !== start.id) {
    addIssue(
      'entry_node_missing',
      'graph.entryNodeId',
      '智能体入口必须指向唯一的开始节点。',
      start.id
    );
  }

  if (start && step && end) {
    const expectedEdges: ControlEdge[] = [
      {
        from: { nodeId: start.id, port: 'success' },
        to: { nodeId: step.id, port: 'control' }
      },
      output
        ? {
            from: { nodeId: step.id, port: 'success' },
            to: { nodeId: output.id, port: 'control' }
          }
        : {
            from: { nodeId: step.id, port: 'success' },
            to: { nodeId: end.id, port: 'control' }
          },
      ...(output
        ? [
            {
              from: { nodeId: output.id, port: 'success' },
              to: { nodeId: end.id, port: 'control' }
            }
          ]
        : [])
    ];
    const expected = new Set(expectedEdges.map(controlEdgeKey));
    const actual = spec.graph.controlEdges.map(controlEdgeKey);
    if (actual.length !== expected.size || actual.some((edge) => !expected.has(edge))) {
      addIssue(
        'incomplete_control_flow',
        'graph.controlEdges',
        '智能体执行路径必须是“开始 → 智能体执行 → 输出（可选）→ 结束”。'
      );
    }
  }

  if (step) {
    const nodePath = `graph.nodes[${spec.graph.nodes.indexOf(step)}]`;
    const modelDependencyId = step.config.agentStep.modelDependencyId;
    if (
      !spec.dependencyRequirements.some(
        (dependency) => dependency.id === modelDependencyId && dependency.kind === 'model'
      )
    ) {
      addIssue(
        'unresolved_dependency',
        `${nodePath}.config.agentStep.modelDependencyId`,
        '智能体模型尚未固定到可运行版本。',
        step.id,
        'model_required'
      );
    }
    if (!step.config.agentStep.instructions.trim()) {
      addIssue(
        'configuration_mismatch',
        `${nodePath}.config.agentStep.instructions`,
        '请说明智能体要完成的任务、边界和完成标准。',
        step.id,
        'instructions_required'
      );
    }
    if (
      step.inputs.length !== 1 ||
      step.inputs[0]?.schemaRef !== '#/schemas/ModelRequest' ||
      step.outputs.length !== 1 ||
      step.outputs[0]?.schemaRef !== '#/schemas/ModelResponse'
    ) {
      addIssue(
        'configuration_mismatch',
        nodePath,
        '智能体执行节点必须使用一个模型请求输入和一个模型响应输出。',
        step.id,
        'input_contract_invalid'
      );
    }

    const pluginBindings = new Map(spec.pluginBindings.map((binding) => [binding.id, binding]));
    const toolIdentities = new Set<string>();
    step.config.agentStep.tools.forEach((tool, index) => {
      const path = `${nodePath}.config.agentStep.tools[${index}]`;
      const binding = pluginBindings.get(tool.pluginBindingId);
      if (!binding || !binding.operations.includes(tool.operation)) {
        addIssue(
          'unresolved_dependency',
          path,
          '智能体插件没有对应的固定插件绑定与操作。',
          step.id,
          'plugin_unavailable'
        );
      }
      if (
        !normalizedIdentifier(tool.pluginBindingId) ||
        !normalizedIdentifier(tool.operation) ||
        !tool.description.trim() ||
        [...tool.description].length > 1024
      ) {
        addIssue(
          'configuration_mismatch',
          path,
          '智能体插件描述不符合当前合同。',
          step.id,
          'plugin_invalid'
        );
      }
      const identity = `${tool.pluginBindingId}\0${tool.operation}`;
      if (toolIdentities.has(identity)) {
        addIssue(
          'configuration_mismatch',
          path,
          '同一个智能体插件操作不能重复授权。',
          step.id,
          'plugin_duplicate'
        );
      }
      toolIdentities.add(identity);
    });
  }

  return {
    valid: issues.length === 0,
    issues,
    stats: {
      nodes: spec.graph.nodes.length,
      edges: spec.graph.controlEdges.length
    }
  };
}

function controlEdgeKey(edge: ControlEdge) {
  return `${edge.from.nodeId}:${edge.from.port}->${edge.to.nodeId}:${edge.to.port}`;
}

function controlEndpointKey(nodeId: string, port: string) {
  return `${nodeId}\u0000${port}`;
}

function controlPortDisplayName(port: string) {
  const labels: Record<string, string> = {
    success: '成功',
    timeout: '超时',
    error: '错误',
    body: '循环体',
    done: '完成',
    continue: '继续',
    default: '默认',
    // Condition/Router/IntentDetector default ports (agentDraftFactory) and the
    // canvas port labels in workflowPorts control these; name them here too.
    if: '满足条件',
    else: '否则',
    other: '其他',
    control: '进入'
  };
  return labels[port] ?? port;
}

function computeDominators(
  entryNodeID: string,
  nodeByID: ReadonlyMap<string, WorkflowNodeSpec>,
  incoming: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, Set<string>> {
  const outgoing = new Map<string, Set<string>>();
  incoming.forEach((sources, target) => {
    sources.forEach((source) => {
      outgoing.set(source, new Set([...(outgoing.get(source) ?? []), target]));
    });
  });
  const reachable = new Set<string>();
  const pending = [entryNodeID];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || reachable.has(current) || !nodeByID.has(current)) continue;
    reachable.add(current);
    pending.push(...(outgoing.get(current) ?? []));
  }
  const dominators = new Map<string, Set<string>>();
  nodeByID.forEach((_node, nodeID) => {
    dominators.set(
      nodeID,
      nodeID === entryNodeID ? new Set([nodeID]) : new Set(reachable.has(nodeID) ? reachable : [])
    );
  });

  for (let pass = 0; pass < nodeByID.size; pass += 1) {
    let changed = false;
    for (const nodeID of reachable) {
      if (nodeID === entryNodeID) continue;
      const predecessors = [...(incoming.get(nodeID) ?? [])].filter((id) => reachable.has(id));
      const intersection =
        predecessors.length === 0
          ? new Set<string>()
          : intersectSets(predecessors.map((id) => dominators.get(id) ?? new Set<string>()));
      intersection.add(nodeID);
      if (!setsEqual(intersection, dominators.get(nodeID) ?? new Set())) {
        dominators.set(nodeID, intersection);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return dominators;
}

function inferLoopLocals(
  graph: WorkflowGraphSpec,
  nodeByID: ReadonlyMap<string, WorkflowNodeSpec>,
  schemaByRef: ReadonlyMap<string, ValueSchema>,
  loopBodies: ReadonlyMap<string, ReadonlySet<string>>
) {
  const localsByNode = new Map<string, Map<string, ValueSchema>>();
  for (let pass = 0; pass < graph.nodes.length; pass += 1) {
    let changed = false;
    for (const node of graph.nodes) {
      if (node.kind !== 'Loop' && node.kind !== 'Batch') continue;
      const outerLocals = localsByNode.get(node.id) ?? new Map<string, ValueSchema>();
      const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
      const collection = inferExpressionSchema(
        config.collection,
        nodeByID,
        schemaByRef,
        outerLocals
      );
      if (collection?.type !== 'array' || !collection.items) continue;
      const loopLocals = new Map(outerLocals);
      // Batch binds the chunk — a sub-array of the same item type — not a
      // single element, so the body sees the collection's array schema.
      loopLocals.set(config.itemName, node.kind === 'Batch' ? collection : collection.items);
      loopLocals.set('index', scalarSchema('integer'));
      for (const bodyNodeID of loopBodies.get(node.id) ?? []) {
        const current = new Map(localsByNode.get(bodyNodeID) ?? []);
        const before = current.size;
        loopLocals.forEach((schema, name) => current.set(name, schema));
        localsByNode.set(bodyNodeID, current);
        if (current.size !== before) changed = true;
      }
    }
    if (!changed) break;
  }
  return localsByNode;
}

function loopBodyNodeIds(loopNodeID: string, edges: readonly ControlEdge[]) {
  const outgoing = new Map<string, ControlEdge[]>();
  edges.forEach((edge) => {
    outgoing.set(edge.from.nodeId, [...(outgoing.get(edge.from.nodeId) ?? []), edge]);
  });
  const bodyNodes = new Set<string>();
  const pending = (outgoing.get(loopNodeID) ?? [])
    .filter(({ from }) => from.port === 'body')
    .map(({ to }) => to.nodeId);
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || current === loopNodeID || bodyNodes.has(current)) continue;
    bodyNodes.add(current);
    for (const edge of outgoing.get(current) ?? []) {
      if (edge.to.nodeId === loopNodeID && edge.to.port === 'continue') continue;
      pending.push(edge.to.nodeId);
    }
  }
  return bodyNodes;
}

function intersectSets(sets: readonly ReadonlySet<string>[]) {
  if (sets.length === 0) return new Set<string>();
  return new Set([...sets[0]!].filter((value) => sets.every((set) => set.has(value))));
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function inferExpressionSchema(
  expression: Expression,
  nodeByID: ReadonlyMap<string, WorkflowNodeSpec>,
  schemaByRef: ReadonlyMap<string, ValueSchema>,
  locals: ReadonlyMap<string, ValueSchema> = new Map()
): ValueSchema | undefined {
  switch (expression.kind) {
    case 'ref': {
      const sourceID = expression.ref.reference.split('.')[0] ?? '';
      const local = locals.get(sourceID);
      if (local) {
        return selectSchemaPath(local, expression.ref.reference.split('.').slice(1));
      }
      const source = nodeByID.get(sourceID);
      return source ? schemaForReference(expression.ref.reference, source, schemaByRef) : undefined;
    }
    case 'select': {
      const source = inferExpressionSchema(expression.select.source, nodeByID, schemaByRef, locals);
      return source ? selectSchemaPath(source, expression.select.path) : undefined;
    }
    case 'literal':
      return scalarSchema(expression.literal.value.kind);
    case 'object':
      return {
        type: 'object',
        enum: [],
        properties: expression.object.fields.flatMap(({ name, value }) => {
          const schema = inferExpressionSchema(value, nodeByID, schemaByRef, locals);
          return schema ? [{ name, schema }] : [];
        }),
        required: expression.object.fields.map(({ name }) => name)
      };
    case 'array': {
      const itemSchemas = expression.array.items
        .map((item) => inferExpressionSchema(item, nodeByID, schemaByRef, locals))
        .filter((schema): schema is ValueSchema => Boolean(schema));
      return {
        type: 'array',
        enum: [],
        properties: [],
        required: [],
        ...(itemSchemas[0] ? { items: itemSchemas[0] } : {})
      };
    }
    case 'compare':
    case 'boolean':
      return scalarSchema('boolean');
    case 'coalesce': {
      const schemas = expression.coalesce.values
        .map((value) => inferExpressionSchema(value, nodeByID, schemaByRef, locals))
        .filter((schema): schema is ValueSchema => Boolean(schema));
      return schemas.length > 0 &&
        schemas.every(
          (schema) => schemaAssignable(schema, schemas[0]!) && schemaAssignable(schemas[0]!, schema)
        )
        ? schemas[0]
        : undefined;
    }
    case 'map': {
      const item = inferExpressionSchema(expression.map.value, nodeByID, schemaByRef, locals);
      return {
        type: 'array',
        enum: [],
        properties: [],
        required: [],
        ...(item ? { items: item } : {})
      };
    }
  }
}

function schemaForReference(
  reference: string,
  source: WorkflowNodeSpec,
  schemaByRef: ReadonlyMap<string, ValueSchema>
) {
  const [, outputName, ...path] = reference.split('.');
  if (!outputName) return undefined;
  const output = source.outputs.find(({ name }) => name === outputName);
  const schema = output ? schemaByRef.get(output.schemaRef) : undefined;
  return schema ? selectSchemaPath(schema, path) : undefined;
}

function selectSchemaPath(schema: ValueSchema, path: readonly string[]): ValueSchema | undefined {
  let current: ValueSchema | undefined = schema;
  for (const segment of path) {
    if (!current) return undefined;
    if (segment === '[]') {
      current = current.items;
      continue;
    }
    current = current.properties.find(({ name }) => name === segment)?.schema;
  }
  return current;
}

function scalarSchema(kind: 'null' | 'boolean' | 'integer' | 'number' | 'string'): ValueSchema {
  return {
    type: kind,
    enum: [],
    properties: [],
    required: []
  };
}

function schemaAssignable(actual: ValueSchema, expected: ValueSchema): boolean {
  if (actual.type === 'null' && expected.nullable) return true;
  if (actual.type !== expected.type) return false;
  if (expected.format && actual.format && expected.format !== actual.format) return false;
  if (expected.type === 'array') {
    if (!expected.items) return true;
    return !actual.items || schemaAssignable(actual.items, expected.items);
  }
  if (expected.type === 'object') {
    const actualProperties = new Map(actual.properties.map(({ name, schema }) => [name, schema]));
    const expectedNames = new Set(expected.properties.map(({ name }) => name));
    if (actual.properties.some(({ name }) => !expectedNames.has(name))) return false;
    for (const requiredName of expected.required) {
      if (!actualProperties.has(requiredName)) return false;
    }
    return expected.properties.every(({ name, schema }) => {
      const actualProperty = actualProperties.get(name);
      return !actualProperty || schemaAssignable(actualProperty, schema);
    });
  }
  return true;
}

function expressionReferences(expression: Expression): string[] {
  switch (expression.kind) {
    case 'ref':
      return [expression.ref.reference];
    case 'object':
      return expression.object.fields.flatMap(({ value }) => expressionReferences(value));
    case 'array':
      return expression.array.items.flatMap(expressionReferences);
    case 'select':
      return expressionReferences(expression.select.source);
    case 'coalesce':
      return expression.coalesce.values.flatMap(expressionReferences);
    case 'compare':
      return [
        ...expressionReferences(expression.compare.left),
        ...expressionReferences(expression.compare.right)
      ];
    case 'boolean':
      return expression.boolean.operands.flatMap(expressionReferences);
    case 'map':
      return [
        ...expressionReferences(expression.map.source),
        ...expressionReferences(expression.map.value)
      ];
    case 'literal':
      return [];
  }
}

function promptTemplateReferences(template: string): string[] | undefined {
  const references: string[] = [];
  let offset = 0;
  while (offset < template.length) {
    const remainder = template.slice(offset);
    const openOffset = remainder.indexOf('{{');
    const closeOffset = remainder.indexOf('}}');
    if (closeOffset >= 0 && (openOffset < 0 || closeOffset < openOffset)) {
      return undefined;
    }
    if (openOffset < 0) return references;
    const open = offset + openOffset;
    const bodyStart = open + 2;
    const closeRelative = template.slice(bodyStart).indexOf('}}');
    if (closeRelative < 0) return undefined;
    const close = bodyStart + closeRelative;
    const body = template.slice(bodyStart, close);
    if (body.includes('{{')) return undefined;
    const reference = body.trim();
    if (
      !reference ||
      !reference.split('.').every((segment) => /^[a-z0-9][a-z0-9_-]{0,127}$/.test(segment))
    ) {
      return undefined;
    }
    references.push(reference);
    offset = close + 2;
  }
  return references;
}

interface NodeValidationDraft {
  path: string;
  message: string;
  reason?: WorkflowValidationReason;
}

function unresolvedNodeReferences(
  node: WorkflowNodeSpec,
  nodePath: string,
  dependencies: ReadonlyMap<string, WorkflowSpec['dependencyRequirements'][number]['kind']>,
  bindings: ReadonlyMap<string, WorkflowSpec['pluginBindings'][number]>,
  stateSlots: ReadonlySet<string>,
  nodes: ReadonlyMap<string, WorkflowNodeSpec>
): NodeValidationDraft[] {
  switch (node.kind) {
    case 'ModelCall': {
      const message = dependencyMessage(
        dependencies,
        node.config.modelCall.modelDependencyId,
        'model',
        '模型'
      );
      return message
        ? [
            {
              path: `${nodePath}.config.modelCall.modelDependencyId`,
              message,
              reason: 'model_required'
            }
          ]
        : [];
    }
    case 'IntentDetector': {
      const message = dependencyMessage(
        dependencies,
        node.config.intentDetector.modelDependencyId,
        'model',
        '意图识别模型'
      );
      return message
        ? [
            {
              path: `${nodePath}.config.intentDetector.modelDependencyId`,
              message,
              reason: 'model_required'
            }
          ]
        : [];
    }
    case 'AgentCall': {
      const message = dependencyMessage(
        dependencies,
        node.config.agentCall.agentDependencyId,
        'agent',
        '子智能体'
      );
      return message
        ? [
            {
              path: `${nodePath}.config.agentCall.agentDependencyId`,
              message,
              reason: 'agent_required'
            }
          ]
        : [];
    }
    case 'SubWorkflow': {
      const issues: NodeValidationDraft[] = [];
      const message = dependencyMessage(
        dependencies,
        node.config.subWorkflow.workflowDependencyId,
        'workflow',
        '子工作流'
      );
      if (message) {
        issues.push({
          path: `${nodePath}.config.subWorkflow.workflowDependencyId`,
          message,
          reason: 'workflow_required'
        });
      }
      const compensationId = node.config.subWorkflow.compensation?.workflowDependencyId;
      if (compensationId) {
        const compensationMessage = dependencyMessage(
          dependencies,
          compensationId,
          'workflow',
          '补偿工作流'
        );
        if (compensationMessage) {
          issues.push({
            path: `${nodePath}.config.subWorkflow.compensation.workflowDependencyId`,
            message: compensationMessage,
            reason: 'compensation_workflow_required'
          });
        } else if (compensationId.trim() === node.config.subWorkflow.workflowDependencyId.trim()) {
          issues.push({
            path: `${nodePath}.config.subWorkflow.compensation.workflowDependencyId`,
            message: '补偿工作流不能与子工作流相同。',
            reason: 'compensation_workflow_conflict'
          });
        }
      }
      return issues;
    }
    case 'ArtifactExecution': {
      const message = dependencyMessage(
        dependencies,
        node.config.artifactExecution.artifactDependencyId,
        'artifact',
        '执行服务'
      );
      return message
        ? [
            {
              path: `${nodePath}.config.artifactExecution.artifactDependencyId`,
              message,
              reason: 'artifact_required'
            }
          ]
        : [];
    }
    case 'PluginCall': {
      const binding = bindings.get(node.config.pluginCall.pluginBindingId);
      if (!binding) {
        return [
          {
            path: `${nodePath}.config.pluginCall.pluginBindingId`,
            message: `插件绑定 “${node.config.pluginCall.pluginBindingId}” 尚未解析。`,
            reason: 'plugin_required'
          }
        ];
      }
      const operation = node.config.pluginCall.operation;
      return binding.operations.includes(operation)
        ? []
        : [
            {
              path: `${nodePath}.config.pluginCall.operation`,
              message: `操作 “${operation}” 不在所选插件的可用范围内。`,
              reason: 'plugin_operation_unavailable'
            }
          ];
    }
    case 'WebhookCall':
    case 'SendEmail':
    case 'SendMessage':
    case 'DocumentOperation':
    case 'SpreadsheetOperation': {
      const config = node.config.enterpriseAction;
      if (config.setupMode === 'connection') {
        return config.connectionId && config.connectionId !== 'connection-unresolved'
          ? []
          : [
              {
                path: `${nodePath}.config.enterpriseAction.connectionId`,
                message: '请配置一个企业连接。',
                reason: 'enterprise_configuration_required'
              }
            ];
      }
      if (config.setupMode === 'direct') {
        return node.kind === 'WebhookCall' && config.endpoint?.startsWith('https://')
          ? []
          : [
              {
                path: `${nodePath}.config.enterpriseAction.endpoint`,
                message: '请填写 HTTPS Webhook 地址。',
                reason: 'enterprise_configuration_required'
              }
            ];
      }
      const binding = config.pluginBindingId ? bindings.get(config.pluginBindingId) : undefined;
      if (!binding) {
        return [
          {
            path: `${nodePath}.config.enterpriseAction.pluginBindingId`,
            message: '可选扩展尚未选择。',
            reason: 'enterprise_configuration_required'
          }
        ];
      }
      const operation = config.operation;
      return binding.operations.includes(operation)
        ? []
        : [
            {
              path: `${nodePath}.config.enterpriseAction.operation`,
              message: `操作 “${operation}” 不在所选插件的可用范围内。`,
              reason: 'plugin_operation_unavailable'
            }
          ];
    }
    case 'KnowledgeRetrieve': {
      const binding = bindings.get(node.config.knowledgeRetrieve.pluginBindingId);
      if (!binding) {
        return [
          {
            path: `${nodePath}.config.knowledgeRetrieve.pluginBindingId`,
            message: `知识插件绑定 “${node.config.knowledgeRetrieve.pluginBindingId}” 尚未解析。`,
            reason: 'knowledge_source_required'
          }
        ];
      }
      const operation = node.config.knowledgeRetrieve.operation;
      return binding.operations.includes(operation)
        ? []
        : [
            {
              path: `${nodePath}.config.knowledgeRetrieve.operation`,
              message: `知识插件不再支持操作 “${operation}”。`,
              reason: 'plugin_operation_unavailable'
            }
          ];
    }
    case 'MemoryRead':
      return stateSlots.has(node.config.memoryRead.stateSlotId)
        ? []
        : [
            {
              path: `${nodePath}.config.memoryRead.stateSlotId`,
              message: '会话记忆召回契约尚未就绪。',
              reason: 'memory_contract_required'
            }
          ];
    case 'MemoryWrite':
      return stateSlots.has(node.config.memoryWrite.stateSlotId)
        ? []
        : [
            {
              path: `${nodePath}.config.memoryWrite.stateSlotId`,
              message: '会话记忆写入契约尚未就绪。',
              reason: 'memory_contract_required'
            }
          ];
    case 'Parallel': {
      if (node.config.parallel.branches.length < 2) {
        return [
          {
            path: `${nodePath}.config.parallel.branches`,
            message: '至少添加两条独立路径。'
          }
        ];
      }
      const join = nodes.get(node.config.parallel.joinNodeId);
      return join?.kind === 'Join' && join.config.join.sourceNodeId === node.id
        ? []
        : [
            {
              path: `${nodePath}.config.parallel.joinNodeId`,
              message: '请选择一个可用的汇聚节点。'
            }
          ];
    }
    case 'Join': {
      const source = nodes.get(node.config.join.sourceNodeId);
      const branches = source ? structuredJoinBranchNames(source) : undefined;
      if (!source || !branches) {
        return [
          {
            path: `${nodePath}.config.join.sourceNodeId`,
            message: '请选择一个有分支出口的来源节点。'
          }
        ];
      }
      if (source.kind === 'Parallel' && source.config.parallel.joinNodeId !== node.id) {
        return [
          {
            path: `${nodePath}.config.join.sourceNodeId`,
            message: '分支来源与当前汇聚节点未成对关联。'
          }
        ];
      }
      if (source.kind !== 'Parallel' && node.config.join.mode !== 'any') {
        return [
          {
            path: `${nodePath}.config.join.mode`,
            message: '互斥分支需要在任一分支完成后汇聚。'
          }
        ];
      }
      return sameStringSet(node.config.join.branches, branches)
        ? []
        : [
            {
              path: `${nodePath}.config.join.branches`,
              message: '汇聚分支与来源节点不一致，请重新选择分支来源。'
            }
          ];
    }
    case 'Compensate': {
      const target = nodes.get(node.config.compensate.targetNodeId);
      return target?.kind === 'AgentCall' || target?.kind === 'ArtifactExecution'
        ? []
        : [
            {
              path: `${nodePath}.config.compensate.targetNodeId`,
              message: '请选择一个支持撤销的智能体调用或自定义执行节点。'
            }
          ];
    }
    case 'HumanApproval': {
      const issues: NodeValidationDraft[] = [];
      if (
        !node.config.humanApproval.policyRef ||
        node.config.humanApproval.policyRef === 'policy://approval/unresolved'
      ) {
        issues.push({
          path: `${nodePath}.config.humanApproval.policyRef`,
          message: '审批策略尚未配置。'
        });
      }
      if ((node.config.humanApproval.approverUserIds ?? []).length === 0) {
        issues.push({
          path: `${nodePath}.config.humanApproval.approverUserIds`,
          message: '请从通讯录中至少选择一位审批人。',
          reason: 'approval_approver_required'
        });
      }
      return issues;
    }
    case 'EventReceive':
      return node.config.eventReceive.eventType &&
        node.config.eventReceive.eventType !== 'event-unresolved'
        ? []
        : [
            {
              path: `${nodePath}.config.eventReceive.eventType`,
              message: '请填写要接收的事件类型。'
            }
          ];
    case 'Question': {
      const issues: NodeValidationDraft[] = [];
      const question = node.config.question;
      if (
        question.question.kind === 'literal' &&
        question.question.literal?.value.kind === 'string' &&
        !(question.question.literal.value.string ?? '').trim()
      ) {
        issues.push({
          path: `${nodePath}.config.question.question`,
          message: '请填写要向执行发起人提出的问题。',
          reason: 'question_text_required'
        });
      }
      const options = question.options ?? [];
      if (options.length > 10) {
        issues.push({
          path: `${nodePath}.config.question.options`,
          message: '选项最多 10 个。'
        });
      }
      return issues;
    }
    default:
      return [];
  }
}

function nodeDataContractIssues(
  node: WorkflowNodeSpec,
  nodePath: string,
  stateSlots: ReadonlyMap<string, WorkflowSpec['stateContract']['slots'][number]>
): NodeValidationDraft[] {
  if (node.kind === 'MemoryRead') {
    return memoryReadDataContractIssues(node, nodePath, stateSlots);
  }
  if (node.kind === 'MemoryWrite') {
    return memoryWriteDataContractIssues(node, nodePath, stateSlots);
  }
  if (node.kind === 'KnowledgeRetrieve') {
    return knowledgeRetrieveDataContractIssues(node, nodePath);
  }
  if (node.kind === 'MessageReply') {
    return messageReplyDataContractIssues(node, nodePath);
  }
  if (
    node.kind === 'SendEmail' ||
    node.kind === 'SendMessage' ||
    node.kind === 'DocumentOperation' ||
    node.kind === 'SpreadsheetOperation'
  ) {
    const issue = enterpriseRequestIssue(node);
    if (issue) {
      return [
        {
          path: `${nodePath}.inputs[0].expression`,
          message: issue,
          reason: 'enterprise_input_required'
        }
      ];
    }
  }
  const message = nodeDataContractMessage(node);
  if (!message) return [];
  if (
    node.kind === 'ModelCall' &&
    node.inputs.length === 1 &&
    node.outputs.length === 1 &&
    node.inputs[0]?.expression.kind === 'literal' &&
    node.inputs[0].expression.literal.value.kind === 'string' &&
    (node.inputs[0].expression.literal.value.string ?? '').trim() === ''
  ) {
    return [
      {
        path: `${nodePath}.inputs[0].expression`,
        message,
        reason: 'model_input_required'
      }
    ];
  }
  return [{ path: nodePath, message }];
}

function enterpriseRequestIssue(
  node: Extract<
    WorkflowNodeSpec,
    { kind: 'SendEmail' | 'SendMessage' | 'DocumentOperation' | 'SpreadsheetOperation' }
  >
): string | undefined {
  const request = node.inputs[0]?.expression;
  if (node.config.enterpriseAction.setupMode === 'extension') {
    // Extension operations define their own fields. The declared input schema
    // and the real plugin validate them; connection presets do not apply.
    return request ? undefined : '请配置插件操作的请求输入。';
  }
  if (!request || request.kind !== 'object') return '请配置这项企业操作需要的业务数据。';
  const fields = new Map(request.object.fields.map(({ name, value }) => [name, value]));
  const has = (name: string) => expressionHasBusinessValue(fields.get(name));
  switch (node.kind) {
    case 'SendEmail':
      return has('to') && has('subject') && has('body')
        ? undefined
        : '请配置收件人、主题和邮件正文。';
    case 'SendMessage':
      return has('recipients') && has('content') ? undefined : '请配置接收人和消息内容。';
    case 'DocumentOperation':
      if (node.config.enterpriseAction.operation === 'create-document') {
        return has('title') || has('content') ? undefined : '请配置文档标题或正文。';
      }
      return has('document_id') ? undefined : '请配置要读取或更新的文档标识。';
    case 'SpreadsheetOperation':
      if (!has('spreadsheet_id')) return '请配置目标表格标识。';
      return node.config.enterpriseAction.operation === 'read-rows' || has('rows')
        ? undefined
        : '请配置要追加或更新的行数据。';
  }
}

function expressionHasBusinessValue(expression: Expression | undefined): boolean {
  if (!expression) return false;
  switch (expression.kind) {
    case 'ref':
    case 'select':
    case 'map':
    case 'coalesce':
    case 'compare':
    case 'boolean':
      return true;
    case 'literal': {
      const value = expression.literal.value;
      if (value.kind === 'string') return Boolean(value.string?.trim());
      return value.kind !== 'null';
    }
    case 'array':
      return expression.array.items.some(expressionHasBusinessValue);
    case 'object':
      return expression.object.fields.some(({ value }) => expressionHasBusinessValue(value));
  }
}

function knowledgeRetrieveDataContractIssues(
  node: Extract<WorkflowNodeSpec, { kind: 'KnowledgeRetrieve' }>,
  nodePath: string
): NodeValidationDraft[] {
  // The query is one explicit Text input bound by the author; the knowledge
  // base is validated separately by the config-level knowledge_source_required
  // rule.
  const input = node.inputs[0];
  if (
    node.inputs.length !== 1 ||
    input?.name !== 'query' ||
    input.schemaRef !== '#/schemas/Text' ||
    node.outputs.length !== 1
  ) {
    return [
      {
        path: nodePath,
        message: '知识检索需要一项文本检索查询，并保留一项召回结果输出。',
        reason: 'knowledge_query_contract_required'
      }
    ];
  }
  if (
    input.expression.kind === 'literal' &&
    input.expression.literal.value.kind === 'string' &&
    !(input.expression.literal.value.string ?? '').trim()
  ) {
    return [
      {
        path: `${nodePath}.inputs[0].expression`,
        message: '请选择要检索的上游内容，或填写固定检索文本。',
        reason: 'knowledge_query_required'
      }
    ];
  }
  return [];
}

function messageReplyDataContractIssues(
  node: Extract<WorkflowNodeSpec, { kind: 'MessageReply' }>,
  nodePath: string
): NodeValidationDraft[] {
  const input = node.inputs[0];
  const output = node.outputs[0];
  if (
    node.inputs.length !== 1 ||
    input?.name !== 'content' ||
    input.schemaRef !== '#/schemas/Text' ||
    node.outputs.length !== 1 ||
    output?.name !== 'content' ||
    output.schemaRef !== '#/schemas/Text'
  ) {
    return [
      {
        path: nodePath,
        message: '回复消息节点需要一项文本内容和一项内容回显输出。',
        reason: 'message_reply_contract_required'
      }
    ];
  }
  if (
    input.expression.kind === 'literal' &&
    input.expression.literal.value.kind === 'string' &&
    !(input.expression.literal.value.string ?? '').trim()
  ) {
    return [
      {
        path: `${nodePath}.inputs[0].expression`,
        message: '请选择要回复的上游内容，或填写固定回复文本。',
        reason: 'message_reply_content_required'
      }
    ];
  }
  return [];
}

function nodeDataContractMessage(node: WorkflowNodeSpec) {
  if (CONTROL_NODES_WITHOUT_DATA_OUTPUTS.has(node.kind) && node.outputs.length > 0) {
    return '这个控制节点不能声明数据输出。';
  }
  if (node.kind === 'Input' || node.kind === 'Output') {
    return node.inputs.length === 1 &&
      node.outputs.length === 1 &&
      node.inputs[0]?.schemaRef === node.outputs[0]?.schemaRef
      ? undefined
      : '输入和输出节点必须保持一进一出，并使用同一数据结构。';
  }
  if (node.kind === 'Prompt' || node.kind === 'Transform') {
    return node.outputs.length === 1 ? undefined : '这个节点必须声明一个数据输出。';
  }
  if (node.kind === 'ModelCall') {
    const input = node.inputs[0];
    const output = node.outputs[0];
    if (
      node.inputs.length !== 1 ||
      node.outputs.length !== 1 ||
      (input?.schemaRef !== '#/schemas/Text' && input?.schemaRef !== '#/schemas/ModelRequest') ||
      output?.schemaRef !== '#/schemas/ModelResponse'
    ) {
      return '模型调用需要一个文本或聊天请求输入，并声明一个模型响应输出。';
    }
    if (
      input.expression.kind === 'literal' &&
      input.expression.literal.value.kind === 'string' &&
      (input.expression.literal.value.string ?? '').trim() === ''
    ) {
      return '请为模型调用选择提示词变量或填写固定文本。';
    }
    return undefined;
  }
  if (node.kind === 'Loop' || node.kind === 'Batch') {
    const aggregations =
      node.kind === 'Loop' ? node.config.loop.aggregations : node.config.batch.aggregations;
    return sameStringSet(
      node.outputs.map(({ name }) => name),
      aggregations.map(({ outputName }) => outputName)
    )
      ? undefined
      : `${node.kind === 'Loop' ? '循环' : '批量'}聚合必须与数据输出一一对应。`;
  }
  if (node.kind === 'Join') {
    return sameStringSet(
      node.outputs.map(({ name }) => name),
      node.config.join.merges.map(({ outputName }) => outputName)
    )
      ? undefined
      : '汇聚规则必须与数据输出一一对应。';
  }
  return undefined;
}

function memoryReadDataContractIssues(
  node: Extract<WorkflowNodeSpec, { kind: 'MemoryRead' }>,
  nodePath: string,
  stateSlots: ReadonlyMap<string, WorkflowSpec['stateContract']['slots'][number]>
): NodeValidationDraft[] {
  const slot = stateSlots.get(node.config.memoryRead.stateSlotId);
  if (
    !slot ||
    node.config.memoryRead.stateSlotId !== MEMORY_RECALL_STATE_SLOT_ID ||
    slot.persistence !== 'session' ||
    slot.schemaRef !== MEMORY_RECALL_RESULT_SCHEMA_REF ||
    node.inputs.length !== 1 ||
    node.inputs[0]?.schemaRef !== MEMORY_RECALL_REQUEST_SCHEMA_REF ||
    node.outputs.length !== 1 ||
    node.outputs[0]?.schemaRef !== MEMORY_RECALL_RESULT_SCHEMA_REF
  ) {
    return [
      {
        path: nodePath,
        message: '召回记忆节点必须使用平台会话记忆的请求与结果契约。',
        reason: 'memory_contract_required'
      }
    ];
  }
  const issue = memoryRecallRequestIssue(node.inputs[0].expression);
  return issue ? [{ path: `${nodePath}.inputs[0].expression`, ...issue }] : [];
}

function memoryWriteDataContractIssues(
  node: Extract<WorkflowNodeSpec, { kind: 'MemoryWrite' }>,
  nodePath: string,
  stateSlots: ReadonlyMap<string, WorkflowSpec['stateContract']['slots'][number]>
): NodeValidationDraft[] {
  const slot = stateSlots.get(node.config.memoryWrite.stateSlotId);
  if (
    !slot ||
    node.config.memoryWrite.stateSlotId !== MEMORY_APPEND_STATE_SLOT_ID ||
    slot.persistence !== 'session' ||
    slot.schemaRef !== MEMORY_APPEND_REQUEST_SCHEMA_REF ||
    node.inputs.length !== 1 ||
    node.inputs[0]?.schemaRef !== MEMORY_APPEND_REQUEST_SCHEMA_REF ||
    node.outputs.length !== 0
  ) {
    return [
      {
        path: nodePath,
        message: '写入记忆节点必须使用平台会话记忆的消息契约。',
        reason: 'memory_contract_required'
      }
    ];
  }
  const issue = memoryAppendRequestIssue(node.inputs[0].expression);
  return issue ? [{ path: `${nodePath}.inputs[0].expression`, ...issue }] : [];
}

function memoryRecallRequestIssue(
  expression: Expression
): Pick<NodeValidationDraft, 'message' | 'reason'> | undefined {
  if (expression.kind !== 'object') return undefined;
  const query = expression.object.fields.find(({ name }) => name === 'query')?.value;
  const topK = expression.object.fields.find(({ name }) => name === 'top_k')?.value;
  if (!query || !topK || expression.object.fields.length !== 2) {
    return {
      message: '召回请求需要查询内容和召回数量。',
      reason: 'memory_contract_required'
    };
  }
  if (
    query.kind === 'literal' &&
    query.literal.value.kind === 'string' &&
    !(query.literal.value.string ?? '').trim()
  ) {
    return {
      message: '请填写记忆查询内容，或选择一个上游文本变量。',
      reason: 'memory_query_required'
    };
  }
  if (
    topK.kind !== 'literal' ||
    topK.literal.value.kind !== 'integer' ||
    typeof topK.literal.value.integer !== 'number' ||
    topK.literal.value.integer < 1 ||
    topK.literal.value.integer > 100
  ) {
    return {
      message: '召回数量需要是 1–100 之间的整数。',
      reason: 'memory_recall_limit_invalid'
    };
  }
  return undefined;
}

function memoryAppendRequestIssue(
  expression: Expression
): Pick<NodeValidationDraft, 'message' | 'reason'> | undefined {
  if (expression.kind !== 'object') return undefined;
  const role = expression.object.fields.find(({ name }) => name === 'role')?.value;
  const content = expression.object.fields.find(({ name }) => name === 'content')?.value;
  if (!role || !content || expression.object.fields.length !== 2) {
    return {
      message: '写入消息需要消息角色和记忆内容。',
      reason: 'memory_contract_required'
    };
  }
  if (
    role.kind !== 'literal' ||
    role.literal.value.kind !== 'string' ||
    !['user', 'assistant', 'system', 'tool'].includes(role.literal.value.string ?? '')
  ) {
    return {
      message: '消息角色只能是用户、智能体、系统或工具。',
      reason: 'memory_message_role_invalid'
    };
  }
  if (
    content.kind === 'literal' &&
    content.literal.value.kind === 'string' &&
    !(content.literal.value.string ?? '').trim()
  ) {
    return {
      message: '请填写要写入的记忆内容，或选择一个上游文本变量。',
      reason: 'memory_content_required'
    };
  }
  return undefined;
}

function nodeConfigurationIssues(node: WorkflowNodeSpec, nodePath: string): NodeValidationDraft[] {
  if (node.kind === 'Prompt') {
    const template = node.config.prompt.template.trim();
    return template && template !== PROMPT_TEMPLATE_PLACEHOLDER && template !== '请配置提示词。'
      ? []
      : [
          {
            path: `${nodePath}.config.prompt.template`,
            message: '请填写要交给后续步骤的提示词内容。',
            reason: 'prompt_template_required'
          }
        ];
  }
  if (node.kind === 'Condition') {
    return decisionConfigurationIssues(
      node.config.condition.branches,
      node.config.condition.defaultPort,
      '条件',
      `${nodePath}.config.condition.branches`,
      nodePath
    );
  }
  if (node.kind === 'Router') {
    return decisionConfigurationIssues(
      node.config.router.routes,
      node.config.router.defaultPort,
      '路由',
      `${nodePath}.config.router.routes`,
      nodePath
    );
  }
  if (
    node.kind === 'Output' &&
    node.inputs.length === 1 &&
    isUnsetResponseExpression(node.inputs[0]!.expression)
  ) {
    return [
      {
        path: `${nodePath}.inputs[0].expression`,
        message: '请选择要返回的上游内容，或填写固定结果。',
        reason: 'output_result_required'
      }
    ];
  }
  const message = nodeConfigurationMessage(node);
  return message ? [{ path: nodePath, message }] : [];
}

function nodeConfigurationMessage(node: WorkflowNodeSpec) {
  switch (node.kind) {
    case 'Parallel': {
      const branches = node.config.parallel.branches;
      if (branches.some((branch) => !normalizedIdentifier(branch))) {
        return '路径名称只能使用小写字母、数字、- 或 _。';
      }
      if (new Set(branches).size !== branches.length) {
        return '路径名称不能重复。';
      }
      return undefined;
    }
    case 'HumanApproval':
      return portablePositiveInteger(node.config.humanApproval.timeoutSeconds)
        ? undefined
        : '人工审批需要有效的最长等待时间。';
    case 'Wait': {
      const { durationSeconds, timeoutSeconds } = node.config.wait;
      return typeof durationSeconds === 'number' &&
        Number.isSafeInteger(durationSeconds) &&
        durationSeconds >= 0 &&
        portablePositiveInteger(timeoutSeconds) &&
        durationSeconds <= timeoutSeconds
        ? undefined
        : '等待时长不能超过最长等待时间。';
    }
    case 'Schedule':
      return '当前运行时暂不支持定时触发，请移除此节点后再生成可运行版本。';
    case 'EventReceive':
      return normalizedIdentifier(node.config.eventReceive.eventType) &&
        portablePositiveInteger(node.config.eventReceive.timeoutSeconds)
        ? undefined
        : '事件类型只能使用小写字母、数字、- 或 _，并设置有效等待时间。';
    case 'Question': {
      const config = node.config.question;
      const textEmpty =
        config.question.kind === 'literal' &&
        config.question.literal?.value.kind === 'string' &&
        !(config.question.literal.value.string ?? '').trim();
      if (textEmpty) {
        return '请先填写要提出的问题。';
      }
      const options = config.options ?? [];
      if (options.length > 10 || options.some((option) => option.trim().length === 0)) {
        return '选项列表最多 10 个，且不能包含空白选项。';
      }
      return portablePositiveInteger(config.timeoutSeconds) && config.timeoutSeconds <= 86400
        ? undefined
        : '问答超时需要是 1 到 86400 之间的秒数。';
    }
    case 'Checkpoint':
      return normalizedIdentifier(node.config.checkpoint.name)
        ? undefined
        : '检查点名称只能使用小写字母、数字、- 或 _。';
    case 'Compensate':
      return '当前运行时暂不支持直接执行补偿节点。';
    case 'ArtifactExecution':
      return artifactConfigurationMessage(node.config.artifactExecution);
    case 'ToolLoop':
      return undefined;
    case 'VariableAggregator': {
      const groups = node.config.variableAggregator.groups;
      if (groups.length === 0) {
        return '至少需要一个聚合分组。';
      }
      const names = new Set<string>();
      for (const group of groups) {
        if (!normalizedIdentifier(group.outputName)) {
          return '聚合输出名只能使用小写字母、数字、- 或 _。';
        }
        if (names.has(group.outputName)) {
          return '聚合输出名不能重复。';
        }
        names.add(group.outputName);
        if (group.sources.length === 0) {
          return '每个聚合分组至少需要一个来源引用。';
        }
        for (const source of group.sources) {
          const parts = source.split('.');
          if (parts.length !== 2 || parts.some((part) => !normalizedIdentifier(part))) {
            return '来源引用格式需为「节点ID.输出名」。';
          }
        }
      }
      return undefined;
    }
    case 'IntentDetector': {
      const { intents, defaultPort } = node.config.intentDetector;
      if (intents.length === 0) {
        return '意图识别节点至少需要一个意图。';
      }
      if (!normalizedIdentifier(defaultPort) || defaultPort === 'error') {
        return '未识别分支名称只能使用小写字母、数字、- 或 _。';
      }
      const names = new Set<string>();
      for (const intent of intents) {
        if (!normalizedIdentifier(intent.name) || intent.name === 'error') {
          return '意图名称只能使用小写字母、数字、- 或 _。';
        }
        if (names.has(intent.name)) {
          return '意图名称不能重复。';
        }
        if (intent.name === defaultPort) {
          return '意图名称不能与未识别分支重复。';
        }
        names.add(intent.name);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function artifactConfigurationMessage(
  config: Extract<WorkflowNodeSpec, { kind: 'ArtifactExecution' }>['config']['artifactExecution']
) {
  if (!normalizedIdentifier(config.serviceName)) {
    return '执行服务名称只能使用小写字母、数字、- 或 _。';
  }
  const names = new Set<string>();
  for (const binding of config.configuration) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(binding.name)) {
      return '执行配置名称只能使用大写字母、数字或 _。';
    }
    if (names.has(binding.name)) return '执行配置名称不能重复。';
    names.add(binding.name);
    const secretReference = 'secretRef' in binding ? binding.secretRef : undefined;
    if (
      secretReference &&
      !/^secret:\/\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/.test(secretReference)
    ) {
      return '密钥引用格式无效。';
    }
    if (
      /(SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY|CREDENTIAL)/.test(binding.name) &&
      !secretReference
    ) {
      return '敏感配置必须使用密钥引用。';
    }
  }
  return undefined;
}

function decisionConfigurationIssues(
  branches: readonly { name: string; predicate: Expression }[],
  defaultPort: string,
  label: '条件' | '路由',
  branchesPath: string,
  nodePath: string
): NodeValidationDraft[] {
  const issues: NodeValidationDraft[] = [];
  const configurationMessage = decisionBranchConfigurationMessage(branches, defaultPort, label);
  if (configurationMessage) {
    issues.push({ path: nodePath, message: configurationMessage });
  }
  branches.forEach((branch, index) => {
    if (!isUnsetDecisionPredicate(branch.predicate)) return;
    const branchLabel = branch.name.trim() || `第 ${index + 1} 条`;
    issues.push({
      path: `${branchesPath}[${index}].predicate`,
      message: `请为${label}分支“${branchLabel}”设置判断条件。`,
      reason: 'decision_predicate_required'
    });
  });
  return issues;
}

function decisionBranchConfigurationMessage(
  branches: readonly { name: string }[],
  defaultPort: string,
  label: '条件' | '路由'
) {
  if (branches.length === 0) return `${label}节点至少需要一个判断分支。`;
  if (!normalizedIdentifier(defaultPort) || defaultPort === 'error') {
    return '未匹配分支名称只能使用小写字母、数字、- 或 _。';
  }
  const names = branches.map(({ name }) => name);
  if (names.some((name) => !normalizedIdentifier(name) || name === 'error')) {
    return `${label}分支名称只能使用小写字母、数字、- 或 _。`;
  }
  if (names.includes(defaultPort)) return `${label}分支名称不能与未匹配分支重复。`;
  if (new Set(names).size !== names.length) return `${label}分支名称不能重复。`;
  return undefined;
}

function normalizedIdentifier(value: string) {
  return /^[a-z0-9](?:[a-z0-9_-]{0,127})$/.test(value);
}

function portablePositiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function sameStringSet(left: readonly string[], right: readonly string[]) {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((value) => right.includes(value))
  );
}

function dependencyMessage(
  dependencies: ReadonlyMap<string, WorkflowSpec['dependencyRequirements'][number]['kind']>,
  dependencyID: string,
  expectedKind: WorkflowSpec['dependencyRequirements'][number]['kind'],
  label: string
) {
  return dependencies.get(dependencyID) === expectedKind
    ? undefined
    : `${label}依赖 “${dependencyID}” 尚未绑定到固定版本。`;
}
