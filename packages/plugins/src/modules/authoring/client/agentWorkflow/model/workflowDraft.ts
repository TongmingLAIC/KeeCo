import {
  maasGatewayApi,
  type ChatCompletionRequest,
  type ChatCompletionResponse
} from '@keeco/shared/api';
import {
  WORKFLOW_NATIVE_NODE_KINDS,
  type WorkflowNativeNodeKind,
  type WorkflowNodeSpec,
  type WorkflowSpec
} from '@keeco/contracts/graph-definition';
import {
  WorkflowCanvasAdapter,
  type WorkflowSemanticCommand
} from '../canvas/WorkflowCanvasAdapter';
import { createCatalogNode } from './agentDraftFactory';
import { WORKFLOW_AUTHORABLE_NODE_KIND_SET } from './workflowAuthoringRules';
import { WORKFLOW_NODE_CATALOG_DEFINITIONS, workflowNodeKindLabel } from './workflowNodeCatalog';
import { controlInputPorts, controlOutputPorts } from './workflowPorts';
import { workflowFailureText } from './workflowParseFailure';

const MAX_INSTRUCTION_LENGTH = 4_000;
const MAX_SUMMARY_LENGTH = 500;
const MAX_PROMPT_LENGTH = 16_000;
const MAX_OPERATIONS = 20;
const WORKFLOW_NATIVE_NODE_KIND_SET = new Set<string>(WORKFLOW_NATIVE_NODE_KINDS);

export interface WorkflowDraftProposal {
  summary: string;
  changes: string[];
  commands: WorkflowSemanticCommand[];
}

export interface WorkflowDraftRequest {
  spec: WorkflowSpec;
  instruction: string;
  model: string;
}

export type WorkflowDraftCompletion = (
  request: ChatCompletionRequest
) => Promise<ChatCompletionResponse>;

/**
 * Calls the tenant-scoped MaaS gateway and converts the model response into a
 * closed set of reviewable semantic draft commands. The model never receives a
 * lifecycle write primitive and cannot manufacture revisions or releases.
 */
export async function requestWorkflowDraftProposal(
  input: WorkflowDraftRequest,
  complete: WorkflowDraftCompletion = maasGatewayApi.selfChatCompletions
): Promise<WorkflowDraftProposal> {
  const instruction = boundedString(input.instruction, '构建要求', MAX_INSTRUCTION_LENGTH);
  const model = boundedString(input.model, '模型', 512);
  const request: ChatCompletionRequest = {
    model,
    messages: [
      {
        role: 'system',
        content: WORKFLOW_DRAFT_SYSTEM_PROMPT
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction,
          currentWorkflow: {
            key: input.spec.metadata.key,
            name: input.spec.metadata.name,
            goal: input.spec.metadata.description,
            entryNodeId: input.spec.graph.entryNodeId,
            nodes: input.spec.graph.nodes.map((node) => ({
              id: node.id,
              kind: node.kind,
              inputPorts: controlInputPorts(node),
              outputPorts: controlOutputPorts(node)
            })),
            controlEdges: input.spec.graph.controlEdges
          }
        })
      }
    ],
    temperature: 0.2,
    response_format: { type: 'json_object' },
    tlaicTrace: {
      callerType: 'self_gateway',
      callerRuntime: 'workflow-draft-proposal',
      mode: 'workflow',
      tools: []
    }
  };
  const response = await complete(request);
  const content = response.choices?.[0]?.message?.content;
  if (!content?.trim()) {
    throw new Error('模型没有返回可解析的草稿建议，请重试或更换模型。');
  }
  const proposal = parseWorkflowDraftResponse(input.spec, content);
  try {
    WorkflowCanvasAdapter.applySemanticCommands(input.spec, proposal.commands);
  } catch (error) {
    throw new Error(
      `模型建议无法应用到当前工作流：${workflowFailureText(error, '配置不符合工作流规则')}`,
      {
        cause: error
      }
    );
  }
  return proposal;
}

/**
 * Wire contract v1. Only four design-time operations are accepted. Unknown
 * fields are rejected so lifecycle objects cannot be smuggled into a proposal.
 */
export function parseWorkflowDraftResponse(
  spec: WorkflowSpec,
  rawResponse: string
): WorkflowDraftProposal {
  const payload = objectValue(parseJSONResponse(rawResponse), '草稿建议');
  exactKeys(payload, ['version', 'summary', 'operations'], '草稿建议');
  if (payload.version !== 1) {
    throw new Error('草稿建议协议版本不受支持。');
  }
  const summary = boundedString(payload.summary, '建议摘要', MAX_SUMMARY_LENGTH);
  if (!Array.isArray(payload.operations)) {
    throw new Error('草稿建议 operations 必须是数组。');
  }
  if (payload.operations.length === 0 || payload.operations.length > MAX_OPERATIONS) {
    throw new Error(`草稿建议必须包含 1-${MAX_OPERATIONS} 个操作。`);
  }

  const nodes = new Map(spec.graph.nodes.map((node) => [node.id, structuredClone(node)]));
  const aliases = new Map(spec.graph.nodes.map(({ id }) => [id, id]));
  let edges = spec.graph.controlEdges.map((edge) => structuredClone(edge));
  const commands: WorkflowSemanticCommand[] = [];
  const changes: string[] = [];

  payload.operations.forEach((value, index) => {
    const operation = objectValue(value, `operations[${index}]`);
    const type = boundedString(operation.type, `operations[${index}].type`, 64);
    switch (type) {
      case 'addNode': {
        exactKeys(operation, ['type', 'kind', 'nodeId', 'promptTemplate'], `operations[${index}]`);
        const kind = nativeNodeKind(operation.kind, `operations[${index}].kind`);
        const requestedID = boundedString(operation.nodeId, `operations[${index}].nodeId`, 64);
        if (aliases.has(requestedID)) {
          throw new Error(`节点标识重复：${requestedID}`);
        }
        const nodeID = uniqueNodeID(nodes, normalizeNodeID(requestedID));
        const node = createCatalogNode(kind, nodeID);
        if (operation.promptTemplate !== undefined) {
          if (kind !== 'Prompt') {
            throw new Error('promptTemplate 只能用于 Prompt 节点。');
          }
          setPromptTemplate(
            node,
            boundedString(
              operation.promptTemplate,
              `operations[${index}].promptTemplate`,
              MAX_PROMPT_LENGTH
            )
          );
        }
        aliases.set(requestedID, nodeID);
        aliases.set(nodeID, nodeID);
        nodes.set(nodeID, structuredClone(node));
        commands.push({ type: 'add-node', node });
        changes.push(`新增${workflowNodeKindLabel(kind)}节点「${nodeID}」`);
        break;
      }
      case 'updatePrompt': {
        exactKeys(operation, ['type', 'nodeId', 'promptTemplate'], `operations[${index}]`);
        const nodeID = resolveNodeID(
          operation.nodeId,
          aliases,
          nodes,
          `operations[${index}].nodeId`
        );
        const current = nodes.get(nodeID);
        if (!current || current.kind !== 'Prompt') {
          throw new Error(`只能更新 Prompt 节点：${nodeID}`);
        }
        const next = structuredClone(current);
        setPromptTemplate(
          next,
          boundedString(
            operation.promptTemplate,
            `operations[${index}].promptTemplate`,
            MAX_PROMPT_LENGTH
          )
        );
        nodes.set(nodeID, next);
        commands.push({ type: 'replace-node', node: next });
        changes.push(`更新${workflowNodeKindLabel('Prompt')}节点「${nodeID}」`);
        break;
      }
      case 'connect': {
        exactKeys(
          operation,
          ['type', 'fromNodeId', 'fromPort', 'toNodeId', 'toPort'],
          `operations[${index}]`
        );
        const fromNodeID = resolveNodeID(
          operation.fromNodeId,
          aliases,
          nodes,
          `operations[${index}].fromNodeId`
        );
        const toNodeID = resolveNodeID(
          operation.toNodeId,
          aliases,
          nodes,
          `operations[${index}].toNodeId`
        );
        const fromPort = boundedString(operation.fromPort, `operations[${index}].fromPort`, 64);
        const toPort = boundedString(operation.toPort, `operations[${index}].toPort`, 64);
        const edge = {
          from: { nodeId: fromNodeID, port: fromPort },
          to: { nodeId: toNodeID, port: toPort }
        };
        commands.push({
          type: 'connect-port',
          edge
        });
        edges.push(edge);
        changes.push(`连接 ${fromNodeID}.${fromPort} → ${toNodeID}.${toPort}`);
        break;
      }
      case 'disconnect': {
        exactKeys(
          operation,
          ['type', 'fromNodeId', 'fromPort', 'toNodeId', 'toPort'],
          `operations[${index}]`
        );
        const fromNodeID = resolveNodeID(
          operation.fromNodeId,
          aliases,
          nodes,
          `operations[${index}].fromNodeId`
        );
        const toNodeID = resolveNodeID(
          operation.toNodeId,
          aliases,
          nodes,
          `operations[${index}].toNodeId`
        );
        const fromPort = boundedString(operation.fromPort, `operations[${index}].fromPort`, 64);
        const toPort = boundedString(operation.toPort, `operations[${index}].toPort`, 64);
        const edgeIndex = edges.findIndex(
          (edge) =>
            edge.from.nodeId === fromNodeID &&
            edge.from.port === fromPort &&
            edge.to.nodeId === toNodeID &&
            edge.to.port === toPort
        );
        if (edgeIndex < 0) {
          throw new Error(`找不到要断开的连线：${fromNodeID}.${fromPort} → ${toNodeID}.${toPort}`);
        }
        commands.push({ type: 'delete-edges', edgeIndexes: [edgeIndex] });
        edges.splice(edgeIndex, 1);
        changes.push(`断开 ${fromNodeID}.${fromPort} → ${toNodeID}.${toPort}`);
        break;
      }
      case 'deleteNodes': {
        exactKeys(operation, ['type', 'nodeIds'], `operations[${index}]`);
        if (!Array.isArray(operation.nodeIds) || operation.nodeIds.length === 0) {
          throw new Error(`operations[${index}].nodeIds 必须是非空数组。`);
        }
        const nodeIDs = [
          ...new Set(
            operation.nodeIds.map((nodeID, nodeIndex) =>
              resolveNodeID(nodeID, aliases, nodes, `operations[${index}].nodeIds[${nodeIndex}]`)
            )
          )
        ];
        if (nodeIDs.includes(spec.graph.entryNodeId)) {
          throw new Error('草稿建议不能删除工作流入口节点。');
        }
        nodeIDs.forEach((nodeID) => nodes.delete(nodeID));
        const deletedNodeIDs = new Set(nodeIDs);
        edges = edges.filter(
          (edge) => !deletedNodeIDs.has(edge.from.nodeId) && !deletedNodeIDs.has(edge.to.nodeId)
        );
        commands.push({ type: 'delete-nodes', nodeIds: nodeIDs });
        changes.push(`删除节点：${nodeIDs.join('、')}`);
        break;
      }
      default:
        throw new Error(`不支持的草稿操作：${type}`);
    }
  });

  return { summary, changes, commands };
}

/**
 * The proposal's node vocabulary is derived from the same catalog that drives
 * the canvas material rail, so the model can only propose node types the
 * builder can actually author, and catalog edits stay in sync automatically.
 */
const WORKFLOW_DRAFT_NODE_CATALOG = WORKFLOW_NODE_CATALOG_DEFINITIONS.filter(({ kind }) =>
  WORKFLOW_AUTHORABLE_NODE_KIND_SET.has(kind)
)
  .map(({ kind, title, description }) => `- ${kind}（${title}）：${description}`)
  .join('\n');

const WORKFLOW_DRAFT_SYSTEM_PROMPT = `请为平台原生工作流提出草稿建议。你只能提出设计态草稿变更，不能发布、准入、创建版本或运行记录，也不能声称已经执行或验证。

只返回一个 JSON 对象，严格符合：
{
  "version": 1,
  "summary": "面向用户的简短中文摘要",
  "operations": [
    {"type":"addNode","kind":"Prompt","nodeId":"new-prompt","promptTemplate":"可选，仅 Prompt 允许"},
    {"type":"updatePrompt","nodeId":"existing-prompt","promptTemplate":"新的提示词"},
    {"type":"disconnect","fromNodeId":"start","fromPort":"success","toNodeId":"end","toPort":"control"},
    {"type":"connect","fromNodeId":"start","fromPort":"success","toNodeId":"new-prompt","toPort":"control"},
    {"type":"deleteNodes","nodeIds":["obsolete-node"]}
  ]
}

addNode.kind 只能使用当前构建页支持的节点，按需选择最贴合意图的类型：
${WORKFLOW_DRAFT_NODE_CATALOG}

连线端口约定（connect/disconnect 的 fromPort/toPort）：
1. 大多数节点：输入端口 control，输出端口 success；Start 只有输出 success，End 只有输入 control。
2. Wait、HumanApproval、EventReceive：输出端口 success、timeout。
3. Loop：输入端口 control、continue，输出端口 body、done；循环体内的节点从 body 连出并最终连回 continue。
4. 新增 Condition 默认输出 if、else；新增 Router 默认输出 route-1、default；新增 Parallel 默认输出 branch-1、branch-2，且需要与 Join 节点成对使用，不确定如何配对时不要生成。
5. currentWorkflow.nodes 已给出每个现有节点的 inputPorts 和 outputPorts；对现有节点连线必须使用其中列出的端口。

约束：
1. 顶层和每个操作都不得增加未声明字段。
2. 模型调用必须使用原子 ModelCall 节点；只有明确调用一个已发布智能体时才使用 AgentCall，不能用工作流节点模拟智能体内部执行。
3. 操作按顺序执行；引用新增节点时使用该 addNode 的 nodeId。
4. 在已有链路中插入节点时，先用 disconnect 精确断开旧连线，再创建新连线。
5. 不返回 Markdown、代码围栏、解释文字或任何生命周期对象。
6. 最多 ${MAX_OPERATIONS} 个操作；不确定时提出最小、可人工审阅的变更。`;

function parseJSONResponse(rawResponse: string): unknown {
  const trimmed = rawResponse.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const source = (fenced?.[1] ?? trimmed).trim();
  try {
    return JSON.parse(source);
  } catch {
    throw new Error('模型返回的草稿建议不是有效 JSON。');
  }
}

function objectValue(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} 必须是 JSON 对象。`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], path: string) {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    throw new Error(`${path} 包含未授权字段：${unknown.join('、')}`);
  }
  const missing = allowed
    .filter((key) => key !== 'promptTemplate')
    .filter((key) => !(key in value));
  if (missing.length > 0) {
    throw new Error(`${path} 缺少字段：${missing.join('、')}`);
  }
}

function boundedString(value: unknown, path: string, maximum: number): string {
  if (typeof value !== 'string') {
    throw new Error(`${path} 必须是字符串。`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${path} 不能为空。`);
  }
  if (normalized.length > maximum) {
    throw new Error(`${path} 不能超过 ${maximum} 个字符。`);
  }
  return normalized;
}

function nativeNodeKind(value: unknown, path: string): WorkflowNativeNodeKind {
  const kind = boundedString(value, path, 64);
  if (!WORKFLOW_NATIVE_NODE_KIND_SET.has(kind)) {
    throw new Error(`${path} 不是工作流节点类型。`);
  }
  if (!WORKFLOW_AUTHORABLE_NODE_KIND_SET.has(kind as WorkflowNativeNodeKind)) {
    throw new Error(`${path} 是当前构建页暂不支持创建的节点类型。`);
  }
  return kind as WorkflowNativeNodeKind;
}

function resolveNodeID(
  value: unknown,
  aliases: ReadonlyMap<string, string>,
  nodes: ReadonlyMap<string, WorkflowNodeSpec>,
  path: string
) {
  const requested = boundedString(value, path, 64);
  const resolved = aliases.get(requested) ?? requested;
  if (!nodes.has(resolved)) {
    throw new Error(`${path} 引用了不存在或已删除的节点：${requested}`);
  }
  return resolved;
}

function setPromptTemplate(node: WorkflowNodeSpec, template: string) {
  if (node.kind !== 'Prompt') {
    throw new Error(`节点 ${node.id} 不是 Prompt。`);
  }
  node.config.prompt.template = template;
}

function uniqueNodeID(nodes: ReadonlyMap<string, WorkflowNodeSpec>, base: string) {
  if (!nodes.has(base)) return base;
  let suffix = 2;
  while (nodes.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function normalizeNodeID(value: string) {
  const normalized = value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return normalized || 'draft-node';
}
