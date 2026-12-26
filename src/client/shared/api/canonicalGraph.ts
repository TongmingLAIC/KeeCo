import { parseAgentSpec, parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
export {
  SpecificationParseError,
  parseValueSchema,
  parseAgentSpec,
  parseWorkflowSpec
} from '@keeco/contracts/graph-definition-parser';
import { sha256Hex } from '@keeco/shared/crypto/sha256';
import {
  AGENT_API_VERSION,
  WORKFLOW_API_VERSION,
  CANONICAL_COMPILER_VERSION,
  WORKFLOW_CANONICAL_COMPILER_VERSION,
  type AgentSpec,
  type WorkflowSpec,
  type AgentSpecDraftFingerprint,
  type WorkflowSpecDraftFingerprint,
  type Expression,
  type NodeSpec,
  type ScalarValue,
  type ValueSchema
} from '@keeco/contracts/graph-definition';

type UnknownObject = Record<string, unknown>;

const utf8Encoder = new TextEncoder();

function compareUTF8(left: string, right: string): number {
  const leftBytes = utf8Encoder.encode(left);
  const rightBytes = utf8Encoder.encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) {
      return difference;
    }
  }
  return leftBytes.length - rightBytes.length;
}

function sortedStrings(values: string[]): string[] {
  return [...values].sort(compareUTF8);
}

function controlEdgeKey(edge: AgentSpec['graph']['controlEdges'][number]): string {
  return [edge.from.nodeId, edge.from.port, edge.to.nodeId, edge.to.port].join('\0');
}

function normalizeSharedSpecificationFields<
  T extends Pick<
    AgentSpec | WorkflowSpec,
    | 'metadata'
    | 'graph'
    | 'pluginBindings'
    | 'stateContract'
    | 'triggerContract'
    | 'evaluationPolicy'
    | 'observabilityPolicy'
    | 'dependencyRequirements'
  >
>(spec: T): T {
  const normalized = structuredClone(spec);
  normalized.metadata.tags = sortedStrings(normalized.metadata.tags);
  normalized.graph.nodes.sort((left, right) => compareUTF8(left.id, right.id));
  normalized.graph.nodes = normalized.graph.nodes.map(normalizeNode) as T['graph']['nodes'];
  normalized.graph.controlEdges.sort((left, right) =>
    compareUTF8(controlEdgeKey(left), controlEdgeKey(right))
  );
  normalized.graph.schemas.sort((left, right) => compareUTF8(left.name, right.name));
  normalized.graph.schemas = normalized.graph.schemas.map((schema) => ({
    ...schema,
    schema: normalizeValueSchema(schema.schema)
  }));
  normalized.pluginBindings.sort((left, right) => compareUTF8(left.id, right.id));
  normalized.pluginBindings = normalized.pluginBindings.map((binding) => ({
    ...binding,
    operations: sortedStrings(binding.operations)
  }));
  normalized.stateContract.slots.sort((left, right) => compareUTF8(left.id, right.id));
  normalized.triggerContract.triggers.sort((left, right) => compareUTF8(left.id, right.id));
  normalized.evaluationPolicy.requiredSuites = sortedStrings(
    normalized.evaluationPolicy.requiredSuites
  );
  normalized.observabilityPolicy.metrics = sortedStrings(normalized.observabilityPolicy.metrics);
  normalized.dependencyRequirements.sort((left, right) => compareUTF8(left.id, right.id));
  return normalized;
}

function scalarSortKey(value: ScalarValue): string {
  return [
    value.kind,
    String(value.kind === 'boolean' ? (value.boolean ?? false) : false),
    String(value.kind === 'integer' ? (value.integer ?? 0) : 0),
    value.kind === 'number' ? value.number : '',
    value.kind === 'string' ? (value.string ?? '') : ''
  ].join('\0');
}

function normalizeValueSchema(schema: ValueSchema): ValueSchema {
  const normalized = structuredClone(schema);
  if (normalized.description !== undefined) {
    const description = normalized.description.trim();
    if (description) {
      normalized.description = description;
    } else {
      delete normalized.description;
    }
  }
  normalized.enum.sort((left, right) => compareUTF8(scalarSortKey(left), scalarSortKey(right)));
  normalized.properties.sort((left, right) => compareUTF8(left.name, right.name));
  normalized.properties = normalized.properties.map((property) => ({
    ...property,
    schema: normalizeValueSchema(property.schema)
  }));
  normalized.required = sortedStrings(normalized.required);
  if (normalized.items !== undefined) {
    normalized.items = normalizeValueSchema(normalized.items);
  }
  return normalized;
}

function normalizeExpression(expression: Expression): Expression {
  const normalized = structuredClone(expression);
  switch (normalized.kind) {
    case 'object':
      normalized.object.fields.sort((left, right) => compareUTF8(left.name, right.name));
      normalized.object.fields = normalized.object.fields.map((field) => ({
        ...field,
        value: normalizeExpression(field.value)
      }));
      return normalized;
    case 'array':
      normalized.array.items = normalized.array.items.map(normalizeExpression);
      return normalized;
    case 'select':
      normalized.select.source = normalizeExpression(normalized.select.source);
      return normalized;
    case 'coalesce':
      normalized.coalesce.values = normalized.coalesce.values.map(normalizeExpression);
      return normalized;
    case 'compare':
      normalized.compare.left = normalizeExpression(normalized.compare.left);
      normalized.compare.right = normalizeExpression(normalized.compare.right);
      return normalized;
    case 'boolean':
      normalized.boolean.operands = normalized.boolean.operands.map(normalizeExpression);
      return normalized;
    case 'map':
      normalized.map.source = normalizeExpression(normalized.map.source);
      normalized.map.value = normalizeExpression(normalized.map.value);
      return normalized;
    default:
      return normalized;
  }
}

function normalizeNode(node: NodeSpec): NodeSpec {
  const normalized = structuredClone(node);
  const displayName =
    typeof normalized.displayName === 'string'
      ? normalized.displayName.trim()
      : normalized.displayName;
  if (displayName) {
    normalized.displayName = displayName;
  } else {
    delete normalized.displayName;
  }
  normalized.failurePolicy.mode ??= 'fail';
  // Mirror the backend normalizer: empty defaults drop out so canonical bytes
  // stay identical to drafts authored before the defaultValue extension.
  if (normalized.failurePolicy.defaults !== undefined) {
    if (normalized.failurePolicy.defaults.length === 0) {
      delete normalized.failurePolicy.defaults;
    } else {
      normalized.failurePolicy.defaults.sort((left, right) =>
        compareUTF8(left.output, right.output)
      );
    }
  }
  normalized.inputs.sort((left, right) => compareUTF8(left.name, right.name));
  normalized.inputs = normalized.inputs.map((input) => ({
    ...input,
    expression: normalizeExpression(input.expression)
  }));
  normalized.outputs.sort((left, right) => compareUTF8(left.name, right.name));

  switch (normalized.kind) {
    case 'AgentStep':
      normalized.config.agentStep.tools.sort((left, right) => {
        const binding = compareUTF8(left.pluginBindingId, right.pluginBindingId);
        return binding === 0 ? compareUTF8(left.operation, right.operation) : binding;
      });
      break;
    case 'Transform':
      normalized.config.transform.expression = normalizeExpression(
        normalized.config.transform.expression
      );
      break;
    case 'Text':
      normalized.config.text.input = normalizeExpression(normalized.config.text.input);
      break;
    case 'Json':
      // The inline parse schema copies verbatim, matching the Go normalizer:
      // neither side re-orders inline schema members.
      normalized.config.json.input = normalizeExpression(normalized.config.json.input);
      break;
    case 'Condition':
      normalized.config.condition.branches = normalized.config.condition.branches.map((branch) => ({
        ...branch,
        predicate: normalizeExpression(branch.predicate)
      }));
      break;
    case 'Router':
      normalized.config.router.routes = normalized.config.router.routes.map((route) => ({
        ...route,
        predicate: normalizeExpression(route.predicate)
      }));
      break;
    case 'Loop':
      normalized.config.loop.collection = normalizeExpression(normalized.config.loop.collection);
      normalized.config.loop.itemKey = normalizeExpression(normalized.config.loop.itemKey);
      // The separator joins verbatim, including whitespace-only separators
      // such as a newline; canonicalization copies it byte-for-byte like Go.
      normalized.config.loop.aggregations.sort((left, right) =>
        compareUTF8(left.outputName, right.outputName)
      );
      break;
    case 'Batch':
      normalized.config.batch.collection = normalizeExpression(normalized.config.batch.collection);
      normalized.config.batch.aggregations.sort((left, right) =>
        compareUTF8(left.outputName, right.outputName)
      );
      break;
    case 'Question':
      normalized.config.question.question = normalizeExpression(
        normalized.config.question.question
      );
      // Options copy verbatim (nil → []); Go canonicalization copies the
      // slice byte-for-byte without sorting or trimming.
      normalized.config.question.options = [...(normalized.config.question.options ?? [])];
      break;
    case 'ToolLoop':
      normalized.config.toolLoop.toolCalls = normalizeExpression(
        normalized.config.toolLoop.toolCalls
      );
      break;
    case 'VariableAggregator':
      normalized.config.variableAggregator.groups.sort((left, right) =>
        compareUTF8(left.outputName, right.outputName)
      );
      normalized.config.variableAggregator.groups = normalized.config.variableAggregator.groups.map(
        (group) => ({
          ...group,
          sources: sortedStrings(group.sources)
        })
      );
      break;
    case 'IntentDetector':
      normalized.config.intentDetector.intents = normalized.config.intentDetector.intents
        .map((intent) => ({
          ...intent,
          examples: [...(intent.examples ?? [])].sort(compareUTF8)
        }))
        .sort((left, right) => compareUTF8(left.name, right.name));
      break;
    case 'Parallel':
      normalized.config.parallel.branches = sortedStrings(normalized.config.parallel.branches);
      break;
    case 'Join':
      normalized.config.join.branches = sortedStrings(normalized.config.join.branches);
      normalized.config.join.merges.sort((left, right) =>
        compareUTF8(left.outputName, right.outputName)
      );
      normalized.config.join.merges = normalized.config.join.merges.map((merge) => ({
        ...merge,
        sources: [...merge.sources].sort((left, right) => compareUTF8(left.branch, right.branch))
      }));
      break;
    case 'ArtifactExecution':
      normalized.config.artifactExecution.configuration.sort((left, right) =>
        compareUTF8(left.name, right.name)
      );
      normalized.config.artifactExecution.configuration =
        normalized.config.artifactExecution.configuration.map((binding) =>
          binding.value === undefined
            ? binding
            : {
                ...binding,
                value: normalizeExpression(binding.value)
              }
        );
      break;
    default:
      break;
  }
  return normalized;
}

export function normalizeAgentSpec(spec: AgentSpec): AgentSpec {
  parseAgentSpec(spec);
  const normalized = normalizeSharedSpecificationFields(spec);
  normalized.instructions.guardrails = sortedStrings(normalized.instructions.guardrails);
  // conversation is an optional pointer section: leave undefined omitted so
  // canonical JSON does not emit an empty conversation object.
  if (normalized.conversation === undefined) {
    delete normalized.conversation;
  }
  normalized.experience.surfaces.sort((left, right) => compareUTF8(left.id, right.id));
  return normalized;
}

export function normalizeWorkflowSpec(spec: WorkflowSpec): WorkflowSpec {
  parseWorkflowSpec(spec);
  return normalizeSharedSpecificationFields(spec);
}

const omitted = Symbol('omitted canonical value');

function canonicalValue(
  value: unknown,
  preserveDefaults = false,
  root = true
): unknown | typeof omitted {
  if (value === undefined) {
    return omitted;
  }
  if (typeof value === 'string') {
    return !preserveDefaults && value.length === 0 ? omitted : value;
  }
  if (typeof value === 'boolean') {
    return preserveDefaults ? value : value ? true : omitted;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(interfaceCopy('规范配置不允许非整数数字 {{v0}}', { v0: String(value) }));
    }
    return !preserveDefaults && value === 0 ? omitted : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const canonical = canonicalValue(item, preserveDefaults, false);
      return canonical === omitted ? null : canonical;
    });
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareUTF8)) {
      // New strict policy sections require explicit false/empty values. Older
      // specifications retain the exact v1 byte representation and digest.
      const canonical = canonicalValue(
        (value as UnknownObject)[key],
        preserveDefaults || (root && (key === 'research' || key === 'authoringExecution')),
        false
      );
      if (canonical !== omitted) {
        result[key] = canonical;
      }
    }
    return result;
  }
  if (value === null && preserveDefaults) return null;
  throw new TypeError(interfaceCopy('规范配置不支持该值：{{v0}}', { v0: String(value) }));
}

function stringifyCanonicalValue(value: unknown): string {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

export function stableCanonicalJSON(spec: AgentSpec): string {
  const canonical = canonicalValue(normalizeAgentSpec(spec));
  if (canonical === omitted) {
    throw new TypeError(interfaceCopy('规范配置为空'));
  }
  return stringifyCanonicalValue(canonical);
}

export function stableCanonicalWorkflowJSON(spec: WorkflowSpec): string {
  const canonical = canonicalValue(normalizeWorkflowSpec(spec));
  if (canonical === omitted) {
    throw new TypeError(interfaceCopy('规范配置为空'));
  }
  return stringifyCanonicalValue(canonical);
}

/**
 * Computes a source-neutral draft fingerprint for authoring feedback.
 *
 * Only the backend Agent Lifecycle compiler performs semantic validation and
 * may mint this byte representation as an immutable Revision identity.
 */
export async function fingerprintAgentSpecDraft(
  spec: AgentSpec
): Promise<AgentSpecDraftFingerprint> {
  const json = stableCanonicalJSON(spec);
  const preimage = `${CANONICAL_COMPILER_VERSION}\n${spec.apiVersion}\n${json}`;
  const digest = await sha256Hex(utf8Encoder.encode(preimage));
  return {
    compilerVersion: CANONICAL_COMPILER_VERSION,
    schemaVersion: AGENT_API_VERSION,
    json,
    digest: `sha256:${digest}`
  };
}

export async function fingerprintWorkflowSpecDraft(
  spec: WorkflowSpec
): Promise<WorkflowSpecDraftFingerprint> {
  const json = stableCanonicalWorkflowJSON(spec);
  const preimage = `${WORKFLOW_CANONICAL_COMPILER_VERSION}\n${spec.apiVersion}\n${json}`;
  const digest = await sha256Hex(utf8Encoder.encode(preimage));
  return {
    compilerVersion: WORKFLOW_CANONICAL_COMPILER_VERSION,
    schemaVersion: WORKFLOW_API_VERSION,
    json,
    digest: `sha256:${digest}`
  };
}
