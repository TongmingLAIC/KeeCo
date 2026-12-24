import { AgentPlatformError } from './types.js';
import {
  buildMappedConversion,
  emptyGraphMapping,
  externalWorkflowNativeNodeId,
  validateWorkflowImportEnvelope,
  type ConversionDiagnostic,
  type ExternalWorkflowGraphMapping,
  type WorkflowImportConversion,
  type WorkflowImportResolutionItem,
  type WorkflowImportSource
} from './workflow-import.js';

/**
 * Bisheng flow import adapter. Faithful port of the legacy Go
 * `integration/source/external/bisheng` package: the pinned export schema is
 * `bisheng.flow/v1`; the unit contract is derived from the scaffold (exactly
 * one declared native value schema), and the only graph that converts directly
 * is exactly one `start` node, exactly one `end` node (both with empty
 * group_params, wrapper id === data.id, v === 1) and exactly one direct
 * start → end edge without type metadata. Everything else becomes resolution
 * items — the adapter never invents a mapping.
 *
 * Registered simplification: same as the coze adapter (JSON.parse + strict
 * key-set scan replaces the bounded-JSON token stream).
 */

const MAX_TRAVERSAL_ELEMENTS = 512;
const MAX_RESOLUTION_ITEMS = 512;

const invalid = (message: string): AgentPlatformError =>
  new AgentPlatformError('workflow_import_invalid', message);

class UnknownFieldError extends Error {}

const resolution = (
  code: string,
  path: string,
  sourceElementId: string,
  message: string
): WorkflowImportResolutionItem => ({ code, path, sourceElementId, message });

// eslint-disable-next-line no-control-regex -- intentional: identity hygiene rejects control chars
const CONTROL = /[\0-\x1f\x7f-]/;

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringValue = (value: string | undefined): string => value ?? '';

function safeSourceIdentity(value: unknown): { text: string; safe: boolean } {
  if (value === undefined || value === null) return { text: '', safe: false };
  if (typeof value !== 'string') throw invalid('source_schema_invalid');
  const safe =
    value !== '' && value.trim() === value && value.length <= 128 && !CONTROL.test(value);
  return { text: value, safe };
}

function safePresentationValue(value: unknown): { text: string; safe: boolean } {
  if (value === undefined || value === null) return { text: '', safe: false };
  if (typeof value !== 'string') throw invalid('source_schema_invalid');
  const trimmed = value.trim();
  const safe = trimmed !== '' && trimmed === value && value.length <= 256 && !CONTROL.test(value);
  return { text: value, safe };
}

function fallbackElementId(value: string, seed: string): string {
  if (value !== '' && value.trim() === value && value.length <= 128 && !CONTROL.test(value)) {
    return value;
  }
  return externalWorkflowNativeNodeId('bisheng', seed);
}

/** Port of nativePortNameFromSchema: schema name → kebab-case port. */
function nativePortNameFromSchema(value: string): string | null {
  if (value === '' || value.length > 128) return null;
  let port = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    const upper = character >= 'A' && character <= 'Z';
    const lower = character >= 'a' && character <= 'z';
    const digit = character >= '0' && character <= '9';
    if (!(upper || lower || (index > 0 && digit))) return null;
    if (upper && index > 0) {
      const previous = value.charAt(index - 1);
      if ((previous >= 'a' && previous <= 'z') || (previous >= '0' && previous <= '9')) port += '-';
    }
    port += upper ? character.toLowerCase() : character;
  }
  return port;
}

const stableIndex = (index: number): string => String(index);

// ---------------------------------------------------------------------------
// Strict pre-scan (DisallowUnknownFields parity). value / options are bounded
// self-handling unions; data.tab accepts any JSON object (presentation).
// ---------------------------------------------------------------------------

const FLOW_KEYS = ['nodes', 'edges', 'viewport'] as const;
const NODE_KEYS = ['id', 'type', 'data'] as const;
const DATA_KEYS = [
  'id',
  'type',
  'v',
  'group_params',
  'name',
  'description',
  'tab',
  'tool_key'
] as const;
const GROUP_KEYS = ['name', 'params', 'description'] as const;
const PARAM_KEYS = [
  'key',
  'label',
  'value',
  'type',
  'help',
  'tab',
  'placeholder',
  'required',
  'options'
] as const;
const EDGE_KEYS = [
  'id',
  'source',
  'sourceHandle',
  'sourceType',
  'target',
  'targetHandle',
  'targetType'
] as const;
const VIEWPORT_KEYS = ['x', 'y', 'zoom'] as const;

const requireKnownKeys = (value: JsonObject, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

function scanStringMember(object: JsonObject, key: string): void {
  const member = object[key];
  if (member !== undefined && member !== null && typeof member !== 'string')
    throw invalid('source_schema_invalid');
}

function scanVersion(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value === 'number') return;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) return;
  throw invalid('source_schema_invalid');
}

function scanGroup(value: unknown): void {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, GROUP_KEYS)) throw new UnknownFieldError();
  scanStringMember(value, 'name');
  scanStringMember(value, 'description');
  const params = value.params;
  if (params === undefined || params === null) return;
  if (!Array.isArray(params)) throw invalid('source_schema_invalid');
  for (const param of params) {
    if (!isObject(param)) throw invalid('source_schema_invalid');
    if (!requireKnownKeys(param, PARAM_KEYS)) throw new UnknownFieldError();
    for (const key of ['key', 'label', 'type', 'help', 'tab', 'placeholder'] as const) {
      scanStringMember(param, key);
    }
    const required = param.required;
    if (required !== undefined && required !== null && typeof required !== 'boolean')
      throw invalid('source_schema_invalid');
    // value / options are bounded self-handling unions: any JSON accepted.
  }
}

function scanNode(value: unknown): void {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, NODE_KEYS)) throw new UnknownFieldError();
  scanStringMember(value, 'id');
  scanStringMember(value, 'type');
  const data = value.data;
  if (data === undefined || data === null) return;
  if (!isObject(data)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(data, DATA_KEYS)) throw new UnknownFieldError();
  for (const key of ['id', 'type', 'name', 'description', 'tool_key'] as const) {
    scanStringMember(data, key);
  }
  scanVersion(data.v);
  const tab = data.tab;
  if (tab !== undefined && tab !== null && !isObject(tab)) throw invalid('source_schema_invalid');
  const groups = data.group_params;
  if (groups === undefined || groups === null) return;
  if (!Array.isArray(groups)) throw invalid('source_schema_invalid');
  for (const group of groups) scanGroup(group);
}

function scanEdge(value: unknown): void {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, EDGE_KEYS)) throw new UnknownFieldError();
  for (const key of EDGE_KEYS) scanStringMember(value, key);
}

function scanFlowWire(wire: JsonObject): void {
  if (!requireKnownKeys(wire, FLOW_KEYS)) throw new UnknownFieldError();
  const nodes = wire.nodes;
  if (nodes !== undefined && nodes !== null) {
    if (!Array.isArray(nodes)) throw invalid('source_schema_invalid');
    for (const node of nodes) scanNode(node);
  }
  const edges = wire.edges;
  if (edges !== undefined && edges !== null) {
    if (!Array.isArray(edges)) throw invalid('source_schema_invalid');
    for (const edge of edges) scanEdge(edge);
  }
  const viewport = wire.viewport;
  if (viewport !== undefined && viewport !== null) {
    if (!isObject(viewport)) throw invalid('source_schema_invalid');
    if (!requireKnownKeys(viewport, VIEWPORT_KEYS)) throw new UnknownFieldError();
    for (const key of VIEWPORT_KEYS) {
      const member = viewport[key];
      if (member !== undefined && member !== null && typeof member !== 'number')
        throw invalid('source_schema_invalid');
    }
  }
}

// ---------------------------------------------------------------------------
// Bounded value union (Go boundedJSONValueWire parity): Present iff non-null;
// Reference only for an exact {node_id?, variable?} string object.
// ---------------------------------------------------------------------------

interface VariableRef {
  nodeId?: string;
  variable?: string;
}

function readBoundedValue(value: unknown): { present: boolean; reference: VariableRef | null } {
  if (value === undefined || value === null) return { present: false, reference: null };
  if (!isObject(value)) return { present: true, reference: null };
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => key !== 'node_id' && key !== 'variable')) {
    return { present: true, reference: null };
  }
  const reference: VariableRef = {};
  for (const [key, target] of [
    ['node_id', 'nodeId'],
    ['variable', 'variable']
  ] as const) {
    const member = value[key];
    if (member === undefined || member === null) continue;
    if (typeof member !== 'string') return { present: true, reference: null };
    reference[target] = member;
  }
  if (reference.nodeId === undefined && reference.variable === undefined) {
    return { present: true, reference: null };
  }
  return { present: true, reference };
}

// ---------------------------------------------------------------------------
// Resolution budget.
// ---------------------------------------------------------------------------

class FlowTraversalBudget {
  elements = 0;
  limited = false;

  enter(path: string, sourceId: string, items: WorkflowImportResolutionItem[]): boolean {
    if (limitReached(items)) {
      this.limited = true;
      return false;
    }
    this.elements += 1;
    if (this.elements <= MAX_TRAVERSAL_ELEMENTS) return true;
    if (!this.limited) {
      this.limited = true;
      appendResolution(
        items,
        resolution(
          'source_structure_limit_exceeded',
          path,
          sourceId,
          'Source structure exceeds the bounded import traversal.'
        )
      );
    }
    return false;
  }
}

function limitReached(items: WorkflowImportResolutionItem[]): boolean {
  return (
    items.length > MAX_RESOLUTION_ITEMS && items.at(-1)?.code === 'source_structure_limit_exceeded'
  );
}

function appendResolution(
  items: WorkflowImportResolutionItem[],
  item: WorkflowImportResolutionItem
): boolean {
  if (limitReached(items)) return false;
  if (items.length < MAX_RESOLUTION_ITEMS) {
    items.push(item);
    return true;
  }
  items.push(
    resolution(
      'source_structure_limit_exceeded',
      item.path,
      item.sourceElementId,
      'Source structure exceeds the bounded import traversal.'
    )
  );
  return false;
}

// ---------------------------------------------------------------------------
// Group parameter inventory (mapGroupExpressions).
// ---------------------------------------------------------------------------

function mapGroupExpressions(
  path: string,
  sourceId: string,
  groups: JsonObject[],
  budget: FlowTraversalBudget,
  items: WorkflowImportResolutionItem[]
): void {
  for (const [groupIndex, group] of groups.entries()) {
    const groupPath = `${path}/data/group_params/${stableIndex(groupIndex)}`;
    if (!budget.enter(groupPath, sourceId, items)) return;
    appendResolution(
      items,
      resolution(
        'source_group_parameter_unsupported',
        groupPath,
        sourceId,
        'Source parameter group requires explicit native reconstruction.'
      )
    );
    if (group.name === undefined || group.name === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${groupPath}/name`,
          sourceId,
          'Group parameter must declare a name.'
        )
      );
    }
    if (group.description === undefined || group.description === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${groupPath}/description`,
          sourceId,
          'Group parameter must declare a description.'
        )
      );
    }
    const params = group.params;
    if (params === undefined || params === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${groupPath}/params`,
          sourceId,
          'Group parameter must declare params.'
        )
      );
      continue;
    }
    for (const [parameterIndex, parameter] of (params as JsonObject[]).entries()) {
      const parameterPath = `${groupPath}/params/${stableIndex(parameterIndex)}`;
      if (!budget.enter(parameterPath, sourceId, items)) return;
      if (parameter.key === undefined || parameter.key === null) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${parameterPath}/key`,
            sourceId,
            'Group parameter must declare a key.'
          )
        );
      }
      if (parameter.type === undefined || parameter.type === null) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${parameterPath}/type`,
            sourceId,
            'Group parameter must declare a type.'
          )
        );
      }
      for (const field of [
        { present: parameter.label !== undefined && parameter.label !== null, name: 'label' },
        { present: parameter.help !== undefined && parameter.help !== null, name: 'help' },
        { present: parameter.tab !== undefined && parameter.tab !== null, name: 'tab' },
        {
          present: parameter.placeholder !== undefined && parameter.placeholder !== null,
          name: 'placeholder'
        },
        {
          present: parameter.required !== undefined && parameter.required !== null,
          name: 'required'
        },
        { present: readBoundedValue(parameter.options).present, name: 'options' }
      ]) {
        if (field.present) {
          appendResolution(
            items,
            resolution(
              'source_parameter_field_unsupported',
              `${parameterPath}/${field.name}`,
              sourceId,
              'Source parameter presentation fields require explicit native reconstruction.'
            )
          );
        }
      }
      const value = readBoundedValue(parameter.value);
      if (!value.present) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${parameterPath}/value`,
            sourceId,
            'Group parameter must declare a value union.'
          )
        );
        continue;
      }
      appendResolution(
        items,
        resolution(
          'source_expression_unsupported',
          `${parameterPath}/value`,
          sourceId,
          'Source expression requires explicit native reconstruction.'
        )
      );
      if (value.reference !== null) {
        if (value.reference.nodeId === undefined) {
          appendResolution(
            items,
            resolution(
              'source_variable_ref_required',
              `${parameterPath}/value/node_id`,
              sourceId,
              'Variable reference must declare node_id.'
            )
          );
        }
        if (value.reference.variable === undefined) {
          appendResolution(
            items,
            resolution(
              'source_variable_ref_required',
              `${parameterPath}/value/variable`,
              sourceId,
              'Variable reference must declare variable.'
            )
          );
        }
        if (value.reference.nodeId !== undefined && value.reference.variable !== undefined) {
          appendResolution(
            items,
            resolution(
              'source_variable_ref_unsupported',
              `${parameterPath}/value`,
              sourceId,
              'Source variable reference requires explicit native reconstruction.'
            )
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Flow mapping (mapFlow).
// ---------------------------------------------------------------------------

const edgeKeyOf = (edge: JsonObject): string =>
  [
    stringValue(edge.id as string | undefined),
    stringValue(edge.source as string | undefined),
    stringValue(edge.sourceHandle as string | undefined),
    stringValue(edge.sourceType as string | undefined),
    stringValue(edge.target as string | undefined),
    stringValue(edge.targetHandle as string | undefined),
    stringValue(edge.targetType as string | undefined)
  ].join('\0');

function nodeInventoryKey(node: JsonObject): string {
  const projection: Record<string, unknown> = {};
  for (const key of NODE_KEYS) {
    if (node[key] !== undefined) projection[key] = node[key];
  }
  return JSON.stringify(projection);
}

const executableId = (node: JsonObject): string => {
  const data = node.data;
  if (!isObject(data)) return '';
  return stringValue(data.id as string | undefined);
};

function readVersion(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  return Number(value as string);
}

function mapFlow(
  wire: JsonObject,
  mapping: ExternalWorkflowGraphMapping,
  diagnostics: ConversionDiagnostic[],
  items: WorkflowImportResolutionItem[]
): void {
  const rawNodes = wire.nodes;
  const rawEdges = wire.edges;
  if (rawNodes === undefined || rawNodes === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        '/source/bisheng/export/nodes',
        'schema',
        'Source export must declare nodes.'
      )
    );
  }
  if (rawEdges === undefined || rawEdges === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        '/source/bisheng/export/edges',
        'schema',
        'Source export must declare edges.'
      )
    );
  }
  const nodes = (Array.isArray(rawNodes) ? [...rawNodes] : []) as JsonObject[];
  nodes.sort((left, right) => {
    const leftId = executableId(left);
    const rightId = executableId(right);
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    const leftKey = nodeInventoryKey(left);
    const rightKey = nodeInventoryKey(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const edges = (Array.isArray(rawEdges) ? [...rawEdges] : []) as JsonObject[];
  edges.sort((left, right) => {
    const leftKey = edgeKeyOf(left);
    const rightKey = edgeKeyOf(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });

  const nodeTypes = new Map<string, string>();
  const nodeIdentityCount = new Map<string, number>();
  for (const node of nodes) {
    if (!isObject(node.data)) continue;
    const identity = safeSourceIdentity(node.data.id);
    if (identity.safe)
      nodeIdentityCount.set(identity.text, (nodeIdentityCount.get(identity.text) ?? 0) + 1);
  }
  const duplicateReported = new Set<string>();
  const budget = new FlowTraversalBudget();
  let startCount = 0;
  let endCount = 0;

  for (const [index, node] of nodes.entries()) {
    const nodePath = `/source/bisheng/export/nodes/${stableIndex(index)}`;
    let elementId = fallbackElementId(executableId(node), nodePath);
    if (!budget.enter(nodePath, elementId, items)) return;
    let mappable = true;
    if (node.id === undefined || node.id === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/id`,
          elementId,
          'Graph node must declare its wrapper identity.'
        )
      );
      mappable = false;
    }
    if (node.type !== undefined && node.type !== null) {
      diagnostics.push({
        code: 'source_node_wrapper_metadata_ignored',
        path: `${nodePath}/type`,
        sourceElementId: elementId,
        message: 'Graph wrapper presentation metadata was not used for native execution.'
      });
    }
    const data = node.data;
    if (data === undefined || data === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/data`,
          elementId,
          'Graph node must declare executable data.'
        )
      );
      continue;
    }
    const dataObject = data as JsonObject;
    for (const presentation of [
      { present: dataObject.name !== undefined && dataObject.name !== null, name: 'name' },
      {
        present: dataObject.description !== undefined && dataObject.description !== null,
        name: 'description'
      },
      { present: dataObject.tab !== undefined && dataObject.tab !== null, name: 'tab' },
      {
        present: dataObject.tool_key !== undefined && dataObject.tool_key !== null,
        name: 'tool_key'
      }
    ]) {
      if (presentation.present) {
        diagnostics.push({
          code: 'source_node_presentation_metadata_ignored',
          path: `${nodePath}/data/${presentation.name}`,
          sourceElementId: elementId,
          message: 'Pinned source presentation metadata was not copied into native execution.'
        });
      }
    }

    const identity = safeSourceIdentity(dataObject.id);
    if (identity.safe) {
      elementId = identity.text;
    } else {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/data/id`,
          elementId,
          'Executable data must declare a bounded identity.'
        )
      );
      mappable = false;
    }
    const wrapper = safeSourceIdentity(node.id);
    if (
      node.id !== undefined &&
      node.id !== null &&
      (!wrapper.safe || !identity.safe || identity.text !== wrapper.text)
    ) {
      appendResolution(
        items,
        resolution(
          'source_node_identity_unsupported',
          `${nodePath}/data/id`,
          elementId,
          'Executable data.id must be bounded and match the graph node identity.'
        )
      );
      mappable = false;
    }
    if (identity.safe && (nodeIdentityCount.get(identity.text) ?? 0) > 1) {
      if (!duplicateReported.has(identity.text)) {
        duplicateReported.add(identity.text);
        appendResolution(
          items,
          resolution(
            'source_node_duplicate',
            `${nodePath}/data/id`,
            elementId,
            'Executable source node identity must be unique.'
          )
        );
      }
      mappable = false;
    }
    const type = dataObject.type;
    if (type === undefined || type === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/data/type`,
          elementId,
          'Executable data must declare its node type.'
        )
      );
      mappable = false;
    } else if (identity.safe && (nodeIdentityCount.get(identity.text) ?? 0) === 1) {
      nodeTypes.set(identity.text, type as string);
    }
    const version = readVersion(dataObject.v);
    if (version === undefined) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/data/v`,
          elementId,
          'Executable data must declare its schema version.'
        )
      );
      mappable = false;
    } else if (version !== 1) {
      appendResolution(
        items,
        resolution(
          'source_node_version_unsupported',
          `${nodePath}/data/v`,
          elementId,
          'Source node schema version is outside the explicit conversion set.'
        )
      );
      mappable = false;
    }
    let groups: JsonObject[] = [];
    if (dataObject.group_params === undefined || dataObject.group_params === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/data/group_params`,
          elementId,
          'Executable data must declare group_params.'
        )
      );
      mappable = false;
    } else {
      groups = dataObject.group_params as JsonObject[];
    }
    if (type === undefined || type === null) {
      mapGroupExpressions(nodePath, elementId, groups, budget, items);
      if (budget.limited) return;
      continue;
    }

    switch (type) {
      case 'start':
        startCount += 1;
        if (groups.length !== 0) {
          appendResolution(
            items,
            resolution(
              'source_group_parameter_unsupported',
              `${nodePath}/data/group_params`,
              elementId,
              'Start supports only the declared unit input scaffold.'
            )
          );
          mappable = false;
          mapGroupExpressions(nodePath, elementId, groups, budget, items);
        }
        if (mappable) mapping.startSourceId = identity.text;
        break;
      case 'end':
        endCount += 1;
        if (groups.length !== 0) {
          appendResolution(
            items,
            resolution(
              'source_group_parameter_unsupported',
              `${nodePath}/data/group_params`,
              elementId,
              'End supports only the declared unit output scaffold.'
            )
          );
          mappable = false;
          mapGroupExpressions(nodePath, elementId, groups, budget, items);
        }
        if (mappable) mapping.endSourceId = identity.text;
        break;
      case 'llm':
        appendResolution(
          items,
          resolution(
            'source_node_llm_unsupported',
            nodePath,
            elementId,
            'LLM nodes require an explicit platform model binding.'
          )
        );
        mapGroupExpressions(nodePath, elementId, groups, budget, items);
        break;
      case 'condition':
        appendResolution(
          items,
          resolution(
            'source_node_condition_unsupported',
            nodePath,
            elementId,
            'Condition nodes require explicit native predicates and branches.'
          )
        );
        mapGroupExpressions(nodePath, elementId, groups, budget, items);
        break;
      default:
        appendResolution(
          items,
          resolution(
            'source_node_unsupported',
            nodePath,
            elementId,
            'Source node type is outside the explicit conversion set.'
          )
        );
        mapGroupExpressions(nodePath, elementId, groups, budget, items);
        break;
    }
    if (budget.limited) return;
  }
  if (startCount !== 1) {
    appendResolution(
      items,
      resolution(
        'source_start_cardinality_unsupported',
        '/source/bisheng/export/nodes',
        'start',
        'Source graph must contain exactly one start node.'
      )
    );
    mapping.startSourceId = '';
  }
  if (endCount !== 1) {
    appendResolution(
      items,
      resolution(
        'source_end_cardinality_unsupported',
        '/source/bisheng/export/nodes',
        'end',
        'Source graph must contain exactly one end node.'
      )
    );
    mapping.endSourceId = '';
  }

  let supportedDirectEdges = 0;
  for (const [index, edge] of edges.entries()) {
    const edgePath = `/source/bisheng/export/edges/${stableIndex(index)}`;
    const edgeId = safeSourceIdentity(edge.id);
    const source = safeSourceIdentity(edge.source);
    const target = safeSourceIdentity(edge.target);
    const edgeElementId = fallbackElementId(edgeId.text, edgePath);
    if (!budget.enter(edgePath, edgeElementId, items)) return;
    const sourceHandle = safePresentationValue(edge.sourceHandle);
    const targetHandle = safePresentationValue(edge.targetHandle);
    if (!edgeId.safe || !source.safe || !target.safe || !sourceHandle.safe || !targetHandle.safe) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          edgePath,
          edgeElementId,
          'Edge must declare bounded id, source, sourceHandle, target, and targetHandle.'
        )
      );
      continue;
    }
    diagnostics.push({
      code: 'source_edge_handles_ignored',
      path: edgePath,
      sourceElementId: edgeId.text,
      message:
        'Source edge handles were validated as presentation metadata and not copied into native ports.'
    });
    const unsupportedForm =
      edge.sourceType !== undefined && edge.sourceType !== null
        ? true
        : edge.targetType !== undefined && edge.targetType !== null;
    if (unsupportedForm) {
      appendResolution(
        items,
        resolution(
          'source_edge_form_unsupported',
          edgePath,
          edgeId.text,
          'Source edge type metadata requires an explicit native mapping.'
        )
      );
    }
    if (
      !unsupportedForm &&
      source.text === mapping.startSourceId &&
      target.text === mapping.endSourceId
    ) {
      supportedDirectEdges += 1;
      continue;
    }
    appendResolution(
      items,
      resolution(
        'source_edge_unsupported',
        edgePath,
        edgeId.text,
        'Source edge cannot be retained without exact native endpoints and handles.'
      )
    );
  }
  mapping.directEdge = supportedDirectEdges === 1 && edges.length === 1;
  if (!mapping.directEdge) {
    appendResolution(
      items,
      resolution(
        'source_edge_cardinality_unsupported',
        '/source/bisheng/export/edges',
        'edge',
        'Source graph must contain exactly one direct start-to-end edge.'
      )
    );
  }
}

/** Convert a pinned bisheng flow export into an import conversion. */
export function convertBishengFlow(
  source: WorkflowImportSource & { kind: 'bisheng' }
): WorkflowImportConversion {
  validateWorkflowImportEnvelope(source);
  const exportText = source.bisheng.export;
  let wire: unknown;
  try {
    wire = JSON.parse(exportText);
  } catch {
    throw invalid('source_schema_invalid');
  }
  if (!isObject(wire)) throw invalid('source_schema_invalid');
  let unknownField = false;
  try {
    scanFlowWire(wire);
  } catch (error) {
    if (error instanceof UnknownFieldError) {
      unknownField = true;
    } else {
      throw error;
    }
  }
  const items: WorkflowImportResolutionItem[] = [];
  const diagnostics: ConversionDiagnostic[] = [];
  const mapping = emptyGraphMapping();
  // Unit contract: exactly one declared native value schema in the scaffold.
  let unitContractOk = false;
  const unitSchema = source.bisheng.scaffold.graph.schemas.at(0);
  if (source.bisheng.scaffold.graph.schemas.length === 1 && unitSchema !== undefined) {
    const portName = nativePortNameFromSchema(unitSchema.name);
    if (portName !== null) {
      mapping.schema = { name: unitSchema.name, schema: structuredClone(unitSchema.schema) };
      mapping.startOutputName = portName;
      mapping.endInputName = portName;
      unitContractOk = true;
    }
  }
  if (!unitContractOk) {
    items.push(
      resolution(
        'source_unit_contract_unsupported',
        '/source/bisheng/scaffold/graph/schemas',
        'schema',
        'BISHENG unit import requires exactly one declared native value schema.'
      )
    );
  }
  if (unknownField) {
    items.push(
      resolution(
        'source_schema_unknown_field',
        '/source/bisheng/export',
        'schema',
        'Source export contains a field outside the pinned schema.'
      )
    );
  } else {
    mapFlow(wire, mapping, diagnostics, items);
  }
  if (!unitContractOk || mapping.startSourceId === '') {
    mapping.startSourceId = '';
    mapping.endSourceId = '';
    mapping.directEdge = false;
  }
  return buildMappedConversion({
    kind: 'bisheng',
    scaffold: source.bisheng.scaffold,
    mapping,
    exportText,
    diagnostics,
    resolutionItems: items
  });
}

export const BISHENG_ADAPTER_VERSION = 'bisheng.flow/v1';
