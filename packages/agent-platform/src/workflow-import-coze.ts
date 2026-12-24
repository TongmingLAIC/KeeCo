import { AgentPlatformError } from './types.js';
import {
  buildMappedConversion,
  digestExportBytes,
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
 * Coze canvas import adapter. Faithful port of the legacy Go
 * `integration/source/external/coze` package: the pinned export schema is
 * `coze.canvas/v1`; the only graph that converts directly is exactly one Entry
 * (type "1") with one scalar output, exactly one Exit (type "2") whose single
 * input is a direct block-output reference to that Entry output, and exactly
 * one direct Entry → Exit edge. Everything else (LLM "3", condition "8",
 * composite blocks, nested schemas, expressions, extra edges…) becomes
 * resolution items — the adapter never invents a mapping.
 *
 * Registered simplification: the Go bounded-JSON token stream (duplicate-key
 * and depth/element budgets inside union values) is replaced by JSON.parse +
 * strict key-set checks; unknown keys at pinned positions collapse to the
 * single `source_schema_unknown_field` item exactly like the Go
 * DisallowUnknownFields path.
 */

const MAX_TRAVERSAL_DEPTH = 16;
const MAX_TRAVERSAL_ELEMENTS = 512;
const MAX_RESOLUTION_ITEMS = 512;

const invalid = (message: string): AgentPlatformError =>
  new AgentPlatformError('workflow_import_invalid', message);

/** Unknown key at a pinned position: whole export collapses to one item. */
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

function fallbackElementId(value: string, seed: string): string {
  if (value !== '' && value.length <= 256 && !CONTROL.test(value)) return value;
  return externalWorkflowNativeNodeId('coze', seed);
}

const safePortName = (value: string): boolean => /^[A-Za-z][A-Za-z0-9]{0,127}$/.test(value);

/** Port of nativeContractNames: kebab-case port + capitalized schema name. */
function nativeContractNames(value: string): { port: string; schema: string } | null {
  if (!safePortName(value)) return null;
  let port = '';
  let schema = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    const upper = character >= 'A' && character <= 'Z';
    if (upper && index > 0) {
      const previous = value.charAt(index - 1);
      if ((previous >= 'a' && previous <= 'z') || (previous >= '0' && previous <= '9')) port += '-';
    }
    const lower = upper ? character.toLowerCase() : character;
    port += lower;
    schema += index === 0 ? lower.toUpperCase() : character;
  }
  return { port, schema };
}

const scalarSchema = (value: string): 'string' | 'integer' | 'number' | 'boolean' | null => {
  switch (value) {
    case 'string':
      return 'string';
    case 'integer':
      return 'integer';
    case 'float':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return null;
  }
};

const stableIndex = (index: number): string => String(index);

// ---------------------------------------------------------------------------
// Wire reading with pinned key sets. Unknown keys at pinned positions mark the
// whole export as unknown-field (Go DisallowUnknownFields parity); wrong types
// are a hard `source_schema_invalid` error.
// ---------------------------------------------------------------------------

function requireKnownKeys(value: JsonObject, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function readStringField(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid('source_schema_invalid');
  return value;
}

function readArrayField(object: JsonObject, key: string): unknown[] | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw invalid('source_schema_invalid');
  return value;
}

function readObjectField(object: JsonObject, key: string): JsonObject | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw invalid('source_schema_invalid');
  return value;
}

const NODE_KEYS = ['id', 'type', 'version', 'data', 'blocks', 'edges', 'meta'] as const;
const DATA_KEYS = ['outputs', 'inputs', 'nodeMeta', 'trigger_parameters', 'size'] as const;
const NODE_META_KEYS = ['description', 'icon', 'subTitle', 'title'] as const;
const INPUTS_KEYS = [
  'inputParameters',
  'branches',
  'note',
  'schemaType',
  'content',
  'streamingOutput',
  'terminatePlan'
] as const;
const PARAMETER_KEYS = ['name', 'input'] as const;
const BLOCK_INPUT_KEYS = ['type', 'schema', 'value'] as const;
const INPUT_VALUE_KEYS = ['type', 'content', 'rawMeta'] as const;
const BRANCH_KEYS = ['condition'] as const;
const CONDITION_KEYS = ['logic', 'conditions'] as const;
const CONDITION_ITEM_KEYS = ['operator', 'left', 'right'] as const;
const EDGE_KEYS = ['sourceNodeID', 'targetNodeID', 'sourcePortID', 'targetPortID'] as const;
const OUTPUT_KEYS = ['name', 'required', 'type', 'schema'] as const;
const REFERENCE_KEYS = ['blockID', 'name', 'path', 'source'] as const;

/**
 * schema union (self-handling, Go schemaUnionWire parity): any non-null value
 * means "nested/unsupported" — unknown members never fail the decode.
 */
function schemaUnionHasNonNullValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function rawMetaHasNonNullValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

interface ReferenceWire {
  blockID?: string;
  name?: string;
  path?: string[];
  source?: string;
}

/**
 * content union (Go inputContentWire parity): only an object with keys ⊆
 * {blockID, name, path, source} whose members are well-typed yields a
 * reference; anything else is "present but not a reference" — never an error.
 */
function readContentReference(value: unknown): {
  present: boolean;
  reference: ReferenceWire | null;
} {
  if (value === undefined) return { present: false, reference: null };
  if (!isObject(value)) return { present: true, reference: null };
  if (!requireKnownKeys(value, REFERENCE_KEYS) || Object.keys(value).length === 0) {
    return { present: true, reference: null };
  }
  const reference: ReferenceWire = {};
  for (const key of ['blockID', 'name', 'source'] as const) {
    const member = value[key];
    if (member === undefined || member === null) continue;
    if (typeof member !== 'string') return { present: true, reference: null };
    reference[key] = member;
  }
  const path = value.path;
  if (path !== undefined && path !== null) {
    if (!Array.isArray(path) || path.some((entry) => typeof entry !== 'string'))
      return { present: true, reference: null };
    reference.path = path as string[];
  }
  return { present: true, reference };
}

interface OutputWire {
  supported: boolean;
  name?: string;
  required?: boolean;
  type?: string;
  schema: unknown;
}

/** output union (Go outputWire parity): unknown keys or member type errors
 *  mark the output unsupported; never a hard decode error. */
function readOutput(value: unknown): OutputWire {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, OUTPUT_KEYS) || Object.keys(value).length === 0) {
    return { supported: false, schema: undefined };
  }
  const name = value.name;
  const required = value.required;
  const type = value.type;
  if (
    (name !== undefined && name !== null && typeof name !== 'string') ||
    (required !== undefined && required !== null && typeof required !== 'boolean') ||
    (type !== undefined && type !== null && typeof type !== 'string')
  ) {
    return { supported: false, schema: undefined };
  }
  return {
    supported: true,
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof required === 'boolean' ? { required } : {}),
    ...(typeof type === 'string' ? { type } : {}),
    schema: value.schema
  };
}

// ---------------------------------------------------------------------------
// Resolution budget (port of traversalBudget / appendResolution).
// ---------------------------------------------------------------------------

class TraversalBudget {
  elements = 0;
  limited = false;

  enter(
    path: string,
    sourceId: string,
    depth: number,
    items: WorkflowImportResolutionItem[]
  ): boolean {
    if (limitReached(items)) {
      this.limited = true;
      return false;
    }
    this.elements += 1;
    if (depth <= MAX_TRAVERSAL_DEPTH && this.elements <= MAX_TRAVERSAL_ELEMENTS) return true;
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
// Unsupported-shape inventory (mapUnsupportedData / mapUnsupportedInputs /
// inspectUnsupportedParameter / inspectCompositeBlock).
// ---------------------------------------------------------------------------

function inspectUnsupportedParameter(
  path: string,
  sourceId: string,
  parameter: unknown,
  budget: TraversalBudget,
  items: WorkflowImportResolutionItem[]
): void {
  if (!budget.enter(path, sourceId, 1, items)) return;
  if (!isObject(parameter)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(parameter, PARAMETER_KEYS)) throw invalid('source_schema_invalid');
  if (parameter.name === undefined || parameter.name === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/name`,
        sourceId,
        'Input parameter must declare a name.'
      )
    );
  } else if (typeof parameter.name !== 'string') {
    throw invalid('source_schema_invalid');
  }
  const input = parameter.input;
  if (input === undefined || input === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/input`,
        sourceId,
        'Input parameter must declare its input union.'
      )
    );
    return;
  }
  if (!isObject(input)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(input, BLOCK_INPUT_KEYS)) throw invalid('source_schema_invalid');
  const inputType = input.type;
  if (inputType === undefined || inputType === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/input/type`,
        sourceId,
        'Input union must declare a schema type.'
      )
    );
  } else if (typeof inputType !== 'string') {
    throw invalid('source_schema_invalid');
  } else if (scalarSchema(inputType) === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_type_unsupported',
        `${path}/input/type`,
        sourceId,
        'Input schema type is outside the scalar conversion set.'
      )
    );
  }
  if (schemaUnionHasNonNullValue(input.schema)) {
    appendResolution(
      items,
      resolution(
        'source_schema_unsupported',
        `${path}/input/schema`,
        sourceId,
        'Nested input schema requires explicit native reconstruction.'
      )
    );
  }
  const value = input.value;
  if (value === undefined || value === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/input/value`,
        sourceId,
        'Input union must declare an expression value.'
      )
    );
    return;
  }
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, INPUT_VALUE_KEYS)) throw invalid('source_schema_invalid');
  const valuePath = `${path}/input/value`;
  appendResolution(
    items,
    resolution(
      'source_expression_unsupported',
      valuePath,
      sourceId,
      'Source expression requires explicit native reconstruction.'
    )
  );
  if (rawMetaHasNonNullValue(value.rawMeta)) {
    appendResolution(
      items,
      resolution(
        'source_expression_metadata_unsupported',
        `${valuePath}/rawMeta`,
        sourceId,
        'Source expression metadata requires explicit native reconstruction.'
      )
    );
  }
  if (value.type === undefined || value.type === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${valuePath}/type`,
        sourceId,
        'Expression union must declare a type.'
      )
    );
  } else if (typeof value.type !== 'string') {
    throw invalid('source_schema_invalid');
  }
  const content = readContentReference(value.content);
  if (!content.present || content.reference === null) return;
  const reference = content.reference;
  for (const required of [
    { value: reference.blockID, name: 'blockID' },
    { value: reference.name, name: 'name' },
    { value: reference.source, name: 'source' }
  ]) {
    if (required.value === undefined) {
      appendResolution(
        items,
        resolution(
          'source_variable_ref_required',
          `${valuePath}/content/${required.name}`,
          sourceId,
          'Source variable reference is missing a required member.'
        )
      );
    }
  }
  if (
    reference.blockID !== undefined &&
    reference.name !== undefined &&
    reference.source !== undefined
  ) {
    appendResolution(
      items,
      resolution(
        'source_variable_ref_unsupported',
        `${valuePath}/content`,
        sourceId,
        'Source variable reference requires explicit native reconstruction.'
      )
    );
  }
}

function mapUnsupportedInputs(
  path: string,
  sourceId: string,
  inputs: JsonObject | undefined,
  budget: TraversalBudget,
  items: WorkflowImportResolutionItem[]
): void {
  if (inputs === undefined) return;
  const parameters = readArrayField(inputs, 'inputParameters');
  if (parameters !== undefined) {
    for (const [index, parameter] of parameters.entries()) {
      inspectUnsupportedParameter(
        `${path}/data/inputs/inputParameters/${stableIndex(index)}`,
        sourceId,
        parameter,
        budget,
        items
      );
      if (budget.limited) return;
    }
  }
  const branches = readArrayField(inputs, 'branches');
  if (branches === undefined) return;
  for (const [branchIndex, branch] of branches.entries()) {
    const branchPath = `${path}/data/inputs/branches/${stableIndex(branchIndex)}`;
    if (!budget.enter(branchPath, sourceId, 1, items)) return;
    if (!isObject(branch)) throw invalid('source_schema_invalid');
    if (!requireKnownKeys(branch, BRANCH_KEYS)) throw invalid('source_schema_invalid');
    appendResolution(
      items,
      resolution(
        'source_branch_unsupported',
        branchPath,
        sourceId,
        'Source branch requires an explicit native predicate mapping.'
      )
    );
    const condition = branch.condition;
    if (condition === undefined || condition === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${branchPath}/condition`,
          sourceId,
          'Branch must declare its condition.'
        )
      );
      continue;
    }
    if (!isObject(condition)) throw invalid('source_schema_invalid');
    if (!requireKnownKeys(condition, CONDITION_KEYS)) throw invalid('source_schema_invalid');
    if (condition.logic === undefined || condition.logic === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${branchPath}/condition/logic`,
          sourceId,
          'Branch condition must declare logic.'
        )
      );
    } else if (typeof condition.logic !== 'number') {
      throw invalid('source_schema_invalid');
    }
    const conditions = condition.conditions;
    if (conditions === undefined || conditions === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${branchPath}/condition/conditions`,
          sourceId,
          'Branch condition must declare conditions.'
        )
      );
      continue;
    }
    if (!Array.isArray(conditions)) throw invalid('source_schema_invalid');
    for (const [conditionIndex, conditionItem] of conditions.entries()) {
      const conditionPath = `${branchPath}/condition/conditions/${stableIndex(conditionIndex)}`;
      if (!budget.enter(conditionPath, sourceId, 1, items)) return;
      if (!isObject(conditionItem)) throw invalid('source_schema_invalid');
      if (!requireKnownKeys(conditionItem, CONDITION_ITEM_KEYS))
        throw invalid('source_schema_invalid');
      if (conditionItem.operator === undefined || conditionItem.operator === null) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${conditionPath}/operator`,
            sourceId,
            'Condition must declare an operator.'
          )
        );
      } else if (typeof conditionItem.operator !== 'number') {
        throw invalid('source_schema_invalid');
      }
      if (conditionItem.left === undefined || conditionItem.left === null) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${conditionPath}/left`,
            sourceId,
            'Condition must declare a left operand.'
          )
        );
      } else {
        inspectUnsupportedParameter(
          `${conditionPath}/left`,
          sourceId,
          conditionItem.left,
          budget,
          items
        );
        if (budget.limited) return;
      }
      if (conditionItem.right !== undefined && conditionItem.right !== null) {
        inspectUnsupportedParameter(
          `${conditionPath}/right`,
          sourceId,
          conditionItem.right,
          budget,
          items
        );
        if (budget.limited) return;
      }
    }
  }
}

function mapUnsupportedData(
  path: string,
  sourceId: string,
  data: JsonObject | undefined,
  budget: TraversalBudget,
  items: WorkflowImportResolutionItem[]
): void {
  if (data === undefined) return;
  const outputs = readArrayField(data, 'outputs');
  if (outputs !== undefined) {
    for (const [index, rawOutput] of outputs.entries()) {
      const outputPath = `${path}/data/outputs/${stableIndex(index)}`;
      if (!budget.enter(outputPath, sourceId, 1, items)) return;
      const output = readOutput(rawOutput);
      if (!output.supported) {
        appendResolution(
          items,
          resolution(
            'source_output_shape_unsupported',
            outputPath,
            sourceId,
            'Source output shape requires explicit native reconstruction.'
          )
        );
        continue;
      }
      if (output.name === undefined) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${outputPath}/name`,
            sourceId,
            'Output must declare a name.'
          )
        );
      }
      if (output.required === undefined) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${outputPath}/required`,
            sourceId,
            'Output must declare whether it is required.'
          )
        );
      }
      if (output.type === undefined) {
        appendResolution(
          items,
          resolution(
            'source_schema_required',
            `${outputPath}/type`,
            sourceId,
            'Output must declare a type.'
          )
        );
      } else if (scalarSchema(output.type) === null) {
        appendResolution(
          items,
          resolution(
            'source_schema_type_unsupported',
            `${outputPath}/type`,
            sourceId,
            'Output schema type is outside the scalar conversion set.'
          )
        );
      }
      if (schemaUnionHasNonNullValue(output.schema)) {
        appendResolution(
          items,
          resolution(
            'source_schema_unsupported',
            `${outputPath}/schema`,
            sourceId,
            'Nested output schema requires explicit native reconstruction.'
          )
        );
      }
    }
  }
  mapUnsupportedInputs(path, sourceId, readObjectField(data, 'inputs'), budget, items);
}

function inspectCompositeBlock(
  path: string,
  block: unknown,
  depth: number,
  budget: TraversalBudget,
  items: WorkflowImportResolutionItem[]
): void {
  if (!isObject(block)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(block, NODE_KEYS)) throw invalid('source_schema_invalid');
  const identity = safeSourceIdentity(block.id);
  const elementId = fallbackElementId(identity.text, path);
  if (!budget.enter(path, elementId, depth, items)) return;
  appendResolution(
    items,
    resolution(
      'source_composite_block_unsupported',
      path,
      elementId,
      'Composite source blocks require explicit native reconstruction.'
    )
  );
  if (!identity.safe) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/id`,
        elementId,
        'Composite block must declare a bounded identity.'
      )
    );
  }
  if (block.type === undefined || block.type === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/type`,
        elementId,
        'Composite block must declare a type.'
      )
    );
  } else if (typeof block.type !== 'string') {
    throw invalid('source_schema_invalid');
  }
  if (block.version === undefined || block.version === null) {
    appendResolution(
      items,
      resolution(
        'source_node_version_required',
        `${path}/version`,
        elementId,
        'Composite block must declare the pinned schema version.'
      )
    );
  } else if (block.version !== 'v1') {
    if (typeof block.version !== 'string') throw invalid('source_schema_invalid');
    appendResolution(
      items,
      resolution(
        'source_node_version_unsupported',
        `${path}/version`,
        elementId,
        'Composite block schema version is outside the explicit conversion set.'
      )
    );
  }
  const data = block.data;
  if (data === undefined || data === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/data`,
        elementId,
        'Composite block must declare data.'
      )
    );
  } else {
    if (!isObject(data)) throw invalid('source_schema_invalid');
    if (!requireKnownKeys(data, DATA_KEYS)) throw invalid('source_schema_invalid');
    mapUnsupportedData(path, elementId, data, budget, items);
    if (budget.limited) return;
  }
  const blocks = block.blocks;
  if (blocks === undefined || blocks === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/blocks`,
        elementId,
        'Composite block must declare nested blocks.'
      )
    );
    return;
  }
  if (!Array.isArray(blocks)) throw invalid('source_schema_invalid');
  for (const [index, child] of blocks.entries()) {
    inspectCompositeBlock(`${path}/blocks/${stableIndex(index)}`, child, depth + 1, budget, items);
    if (budget.limited) return;
  }
}

// ---------------------------------------------------------------------------
// Entry / Exit mapping (mapEntry / mapExit).
// ---------------------------------------------------------------------------

interface CanvasGraphMapping extends ExternalWorkflowGraphMapping {
  sourceOutputName: string;
}

function mapEntry(
  path: string,
  sourceId: string,
  data: JsonObject,
  mapping: CanvasGraphMapping,
  items: WorkflowImportResolutionItem[]
): void {
  const outputs = readArrayField(data, 'outputs');
  if (outputs === undefined || outputs.length !== 1) {
    appendResolution(
      items,
      resolution(
        'source_entry_output_unsupported',
        `${path}/data/outputs`,
        sourceId,
        'Entry must declare exactly one scalar output.'
      )
    );
    return;
  }
  const output = readOutput(outputs.at(0));
  if (!output.supported) {
    appendResolution(
      items,
      resolution(
        'source_output_shape_unsupported',
        `${path}/data/outputs/0`,
        sourceId,
        'Source output shape requires explicit native reconstruction.'
      )
    );
    return;
  }
  if (
    output.name === undefined ||
    output.type === undefined ||
    output.required === undefined ||
    !safePortName(output.name)
  ) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/data/outputs/0`,
        sourceId,
        'Entry output must declare bounded name, required, and type fields.'
      )
    );
    return;
  }
  if (schemaUnionHasNonNullValue(output.schema)) {
    appendResolution(
      items,
      resolution(
        'source_schema_unsupported',
        `${path}/data/outputs/0/schema`,
        sourceId,
        'Nested source output schemas require explicit native reconstruction.'
      )
    );
    return;
  }
  const schemaType = scalarSchema(output.type);
  if (schemaType === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_type_unsupported',
        `${path}/data/outputs/0/type`,
        sourceId,
        'Entry output schema type is outside the scalar conversion set.'
      )
    );
    return;
  }
  const names = nativeContractNames(output.name);
  if (names === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_name_unsupported',
        `${path}/data/outputs/0/name`,
        sourceId,
        'Entry output name cannot form a native unit contract.'
      )
    );
    return;
  }
  mapping.startSourceId = sourceId;
  mapping.sourceOutputName = output.name;
  mapping.startOutputName = names.port;
  mapping.schema = { name: names.schema, schema: { type: schemaType } };
}

function mapExit(
  path: string,
  sourceId: string,
  data: JsonObject,
  mapping: CanvasGraphMapping,
  items: WorkflowImportResolutionItem[]
): void {
  const inputs = readObjectField(data, 'inputs');
  const parameters = inputs === undefined ? undefined : readArrayField(inputs, 'inputParameters');
  if (parameters === undefined || parameters.length !== 1) {
    appendResolution(
      items,
      resolution(
        'source_exit_value_unsupported',
        `${path}/data/inputs/inputParameters`,
        sourceId,
        'Exit must declare exactly one direct Entry output reference.'
      )
    );
    return;
  }
  const parameter = parameters.at(0);
  if (!isObject(parameter)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(parameter, PARAMETER_KEYS)) throw invalid('source_schema_invalid');
  const name = readStringField(parameter, 'name');
  const input = readObjectField(parameter, 'input');
  const inputType = input === undefined ? undefined : readStringField(input, 'type');
  const value = input === undefined ? undefined : readObjectField(input, 'value');
  const valueType = value === undefined ? undefined : readStringField(value, 'type');
  const content =
    value === undefined ? { present: false, reference: null } : readContentReference(value.content);
  if (
    name === undefined ||
    input === undefined ||
    inputType === undefined ||
    value === undefined ||
    valueType === undefined ||
    !content.present
  ) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/data/inputs/inputParameters/0`,
        sourceId,
        'Exit value must declare the complete direct reference structure.'
      )
    );
    return;
  }
  if (!requireKnownKeys(input, BLOCK_INPUT_KEYS)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, INPUT_VALUE_KEYS)) throw invalid('source_schema_invalid');
  if (schemaUnionHasNonNullValue(input.schema)) {
    appendResolution(
      items,
      resolution(
        'source_schema_unsupported',
        `${path}/data/inputs/inputParameters/0/input/schema`,
        sourceId,
        'Nested source input schemas require explicit native reconstruction.'
      )
    );
    return;
  }
  if (rawMetaHasNonNullValue(value.rawMeta)) {
    appendResolution(
      items,
      resolution(
        'source_expression_metadata_unsupported',
        `${path}/data/inputs/inputParameters/0/input/value/rawMeta`,
        sourceId,
        'Source expression metadata requires explicit native reconstruction.'
      )
    );
    return;
  }
  if (!safePortName(name)) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        `${path}/data/inputs/inputParameters/0/name`,
        sourceId,
        'Exit parameter must declare a bounded name.'
      )
    );
    return;
  }
  const inputSchema = scalarSchema(inputType);
  if (inputSchema === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_type_unsupported',
        `${path}/data/inputs/inputParameters/0/input/type`,
        sourceId,
        'Exit input schema type is outside the scalar conversion set.'
      )
    );
    return;
  }
  if (inputSchema !== mapping.schema.schema.type) {
    appendResolution(
      items,
      resolution(
        'source_schema_type_mismatch',
        `${path}/data/inputs/inputParameters/0/input/type`,
        sourceId,
        'Exit input schema must match the referenced Entry output.'
      )
    );
    return;
  }
  const reference = content.reference;
  if (
    valueType !== 'ref' ||
    reference === null ||
    reference.blockID === undefined ||
    reference.name === undefined ||
    reference.source === undefined ||
    reference.source !== 'block-output' ||
    (reference.path !== undefined && reference.path.length !== 0)
  ) {
    appendResolution(
      items,
      resolution(
        'source_expression_unsupported',
        `${path}/data/inputs/inputParameters/0/input/value`,
        sourceId,
        'Exit expression must be a direct block-output reference.'
      )
    );
    return;
  }
  if (
    mapping.startSourceId === '' ||
    reference.blockID !== mapping.startSourceId ||
    reference.name !== mapping.sourceOutputName
  ) {
    appendResolution(
      items,
      resolution(
        'source_variable_ref_unsupported',
        `${path}/data/inputs/inputParameters/0/input/value/content`,
        sourceId,
        'Exit reference must resolve the converted Entry output.'
      )
    );
    return;
  }
  const names = nativeContractNames(name);
  if (names === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_name_unsupported',
        `${path}/data/inputs/inputParameters/0/name`,
        sourceId,
        'Exit parameter name cannot form a native unit contract.'
      )
    );
    return;
  }
  mapping.endSourceId = sourceId;
  mapping.endInputName = names.port;
}

// ---------------------------------------------------------------------------
// Whole-export strict pre-scan (Go json.Decoder.DisallowUnknownFields parity):
// an unknown key at ANY pinned position marks the whole export unknown-field;
// a wrong primitive type at a pinned position is a hard source_schema_invalid.
// Self-handling unions (outputs / versions / content / schema / rawMeta) and
// presentation values (meta / size / note) are skipped — they validate locally.
// ---------------------------------------------------------------------------

function scanBlockInput(value: unknown): void {
  if (value === undefined || value === null) return;
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, BLOCK_INPUT_KEYS)) throw new UnknownFieldError();
  const type = value.type;
  if (type !== undefined && type !== null && typeof type !== 'string')
    throw invalid('source_schema_invalid');
  scanInputValue(value.value);
}

function scanInputValue(value: unknown): void {
  if (value === undefined || value === null) return;
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, INPUT_VALUE_KEYS)) throw new UnknownFieldError();
  const type = value.type;
  if (type !== undefined && type !== null && typeof type !== 'string')
    throw invalid('source_schema_invalid');
  // content / rawMeta are self-handling unions.
}

function scanParameter(value: unknown): void {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, PARAMETER_KEYS)) throw new UnknownFieldError();
  const name = value.name;
  if (name !== undefined && name !== null && typeof name !== 'string')
    throw invalid('source_schema_invalid');
  scanBlockInput(value.input);
}

function scanInputs(value: unknown): void {
  if (value === undefined || value === null) return;
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, INPUTS_KEYS)) throw new UnknownFieldError();
  const parameters = value.inputParameters;
  if (parameters !== undefined && parameters !== null) {
    if (!Array.isArray(parameters)) throw invalid('source_schema_invalid');
    for (const parameter of parameters) scanParameter(parameter);
  }
  const branches = value.branches;
  if (branches !== undefined && branches !== null) {
    if (!Array.isArray(branches)) throw invalid('source_schema_invalid');
    for (const branch of branches) {
      if (!isObject(branch)) throw invalid('source_schema_invalid');
      if (!requireKnownKeys(branch, BRANCH_KEYS)) throw new UnknownFieldError();
      const condition = branch.condition;
      if (condition === undefined || condition === null) continue;
      if (!isObject(condition)) throw invalid('source_schema_invalid');
      if (!requireKnownKeys(condition, CONDITION_KEYS)) throw new UnknownFieldError();
      const logic = condition.logic;
      if (logic !== undefined && logic !== null && typeof logic !== 'number')
        throw invalid('source_schema_invalid');
      const conditions = condition.conditions;
      if (conditions === undefined || conditions === null) continue;
      if (!Array.isArray(conditions)) throw invalid('source_schema_invalid');
      for (const item of conditions) {
        if (!isObject(item)) throw invalid('source_schema_invalid');
        if (!requireKnownKeys(item, CONDITION_ITEM_KEYS)) throw new UnknownFieldError();
        const operator = item.operator;
        if (operator !== undefined && operator !== null && typeof operator !== 'number')
          throw invalid('source_schema_invalid');
        if (item.left !== undefined && item.left !== null) scanParameter(item.left);
        if (item.right !== undefined && item.right !== null) scanParameter(item.right);
      }
    }
  }
  if (
    value.schemaType !== undefined &&
    value.schemaType !== null &&
    typeof value.schemaType !== 'string'
  ) {
    throw invalid('source_schema_invalid');
  }
  scanBlockInput(value.content);
  if (
    value.streamingOutput !== undefined &&
    value.streamingOutput !== null &&
    typeof value.streamingOutput !== 'boolean'
  ) {
    throw invalid('source_schema_invalid');
  }
  if (
    value.terminatePlan !== undefined &&
    value.terminatePlan !== null &&
    typeof value.terminatePlan !== 'string'
  ) {
    throw invalid('source_schema_invalid');
  }
  // note is a presentation value: any JSON accepted.
}

function scanEdge(value: unknown): void {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, EDGE_KEYS)) throw new UnknownFieldError();
  for (const key of EDGE_KEYS) {
    const member = value[key];
    if (member !== undefined && member !== null && typeof member !== 'string')
      throw invalid('source_schema_invalid');
  }
}

function scanNode(value: unknown): void {
  if (!isObject(value)) throw invalid('source_schema_invalid');
  if (!requireKnownKeys(value, NODE_KEYS)) throw new UnknownFieldError();
  for (const key of ['id', 'type', 'version'] as const) {
    const member = value[key];
    if (member !== undefined && member !== null && typeof member !== 'string')
      throw invalid('source_schema_invalid');
  }
  const data = value.data;
  if (data !== undefined && data !== null) {
    if (!isObject(data)) throw invalid('source_schema_invalid');
    if (!requireKnownKeys(data, DATA_KEYS)) throw new UnknownFieldError();
    const outputs = data.outputs;
    if (outputs !== undefined && outputs !== null && !Array.isArray(outputs))
      throw invalid('source_schema_invalid');
    // output members are a self-handling union.
    scanInputs(data.inputs);
    const nodeMeta = data.nodeMeta;
    if (nodeMeta !== undefined && nodeMeta !== null) {
      if (!isObject(nodeMeta)) throw invalid('source_schema_invalid');
      if (!requireKnownKeys(nodeMeta, NODE_META_KEYS)) throw new UnknownFieldError();
      for (const key of NODE_META_KEYS) {
        const member = nodeMeta[key];
        if (member !== undefined && member !== null && typeof member !== 'string')
          throw invalid('source_schema_invalid');
      }
    }
    const triggerParameters = data.trigger_parameters;
    if (triggerParameters !== undefined && triggerParameters !== null) {
      if (!Array.isArray(triggerParameters)) throw invalid('source_schema_invalid');
      for (const parameter of triggerParameters) scanParameter(parameter);
    }
    // size is a presentation value: any JSON accepted.
  }
  const blocks = value.blocks;
  if (blocks !== undefined && blocks !== null) {
    if (!Array.isArray(blocks)) throw invalid('source_schema_invalid');
    for (const block of blocks) scanNode(block);
  }
  const edges = value.edges;
  if (edges !== undefined && edges !== null) {
    if (!Array.isArray(edges)) throw invalid('source_schema_invalid');
    for (const edge of edges) scanEdge(edge);
  }
  // meta is a presentation value: any JSON accepted.
}

function scanCanvasWire(wire: JsonObject): void {
  if (!requireKnownKeys(wire, ['nodes', 'edges', 'versions'])) throw new UnknownFieldError();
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
  // versions is a self-handling union.
}

// ---------------------------------------------------------------------------
// Canvas mapping (mapCanvas).
// ---------------------------------------------------------------------------

const edgeKeyOf = (edge: {
  sourceNodeID?: string | undefined;
  targetNodeID?: string | undefined;
  sourcePortID?: string | undefined;
  targetPortID?: string | undefined;
}): string =>
  [
    stringValue(edge.sourceNodeID),
    stringValue(edge.targetNodeID),
    stringValue(edge.sourcePortID),
    stringValue(edge.targetPortID)
  ].join('\0');

function nodeInventoryKey(node: JsonObject): string {
  const projection: Record<string, unknown> = {};
  for (const key of NODE_KEYS) {
    if (node[key] !== undefined) projection[key] = node[key];
  }
  return JSON.stringify(projection);
}

function mapCanvas(
  wire: JsonObject,
  mapping: CanvasGraphMapping,
  diagnostics: ConversionDiagnostic[],
  items: WorkflowImportResolutionItem[]
): void {
  if (!requireKnownKeys(wire, ['nodes', 'edges', 'versions']))
    throw invalid('source_schema_invalid');
  const rawNodes = wire.nodes;
  const rawEdges = wire.edges;
  if (rawNodes === undefined || rawNodes === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        '/source/coze/export/nodes',
        'schema',
        'Source export must declare nodes.'
      )
    );
  } else if (!Array.isArray(rawNodes)) {
    throw invalid('source_schema_invalid');
  }
  if (rawEdges === undefined || rawEdges === null) {
    appendResolution(
      items,
      resolution(
        'source_schema_required',
        '/source/coze/export/edges',
        'schema',
        'Source export must declare edges.'
      )
    );
  } else if (!Array.isArray(rawEdges)) {
    throw invalid('source_schema_invalid');
  }
  const versions = wire.versions;
  if (versions === undefined || versions === null) {
    appendResolution(
      items,
      resolution(
        'source_canvas_version_required',
        '/source/coze/export/versions/loop',
        'canvas',
        'Canvas must declare the pinned loop schema version.'
      )
    );
  } else if (!isObject(versions)) {
    appendResolution(
      items,
      resolution(
        'source_canvas_version_unsupported',
        '/source/coze/export/versions',
        'canvas',
        'Canvas versions shape is outside the explicit conversion set.'
      )
    );
  } else if (!requireKnownKeys(versions, ['loop']) || Object.keys(versions).length === 0) {
    appendResolution(
      items,
      resolution(
        'source_canvas_version_unsupported',
        '/source/coze/export/versions',
        'canvas',
        'Canvas versions shape is outside the explicit conversion set.'
      )
    );
  } else if (versions.loop === undefined || versions.loop === null) {
    appendResolution(
      items,
      resolution(
        'source_canvas_version_required',
        '/source/coze/export/versions/loop',
        'canvas',
        'Canvas must declare the pinned loop schema version.'
      )
    );
  } else if (typeof versions.loop !== 'string') {
    // A mistyped loop member collapses to "not exact" (Go versionsWire swallows
    // the strict decode error and stays non-exact).
    appendResolution(
      items,
      resolution(
        'source_canvas_version_unsupported',
        '/source/coze/export/versions',
        'canvas',
        'Canvas versions shape is outside the explicit conversion set.'
      )
    );
  } else if (versions.loop !== 'v2') {
    appendResolution(
      items,
      resolution(
        'source_canvas_version_unsupported',
        '/source/coze/export/versions/loop',
        'canvas',
        'Canvas loop schema version is outside the explicit conversion set.'
      )
    );
  }

  const nodes: JsonObject[] = [];
  if (Array.isArray(rawNodes)) {
    for (const node of rawNodes) {
      if (!isObject(node)) throw invalid('source_schema_invalid');
      if (!requireKnownKeys(node, NODE_KEYS)) throw invalid('source_schema_invalid');
      nodes.push(node);
    }
  }
  nodes.sort((left, right) => {
    const leftId = stringValue(readStringField(left, 'id'));
    const rightId = stringValue(readStringField(right, 'id'));
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    const leftKey = nodeInventoryKey(left);
    const rightKey = nodeInventoryKey(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const edges: JsonObject[] = [];
  if (Array.isArray(rawEdges)) {
    for (const edge of rawEdges) {
      if (!isObject(edge)) throw invalid('source_schema_invalid');
      if (!requireKnownKeys(edge, EDGE_KEYS)) throw invalid('source_schema_invalid');
      edges.push(edge);
    }
  }
  const edgeKey = (edge: JsonObject): string =>
    edgeKeyOf({
      ...(readStringField(edge, 'sourceNodeID') !== undefined
        ? { sourceNodeID: readStringField(edge, 'sourceNodeID') }
        : {}),
      ...(readStringField(edge, 'targetNodeID') !== undefined
        ? { targetNodeID: readStringField(edge, 'targetNodeID') }
        : {}),
      ...(readStringField(edge, 'sourcePortID') !== undefined
        ? { sourcePortID: readStringField(edge, 'sourcePortID') }
        : {}),
      ...(readStringField(edge, 'targetPortID') !== undefined
        ? { targetPortID: readStringField(edge, 'targetPortID') }
        : {})
    });
  edges.sort((left, right) => {
    const leftKey = edgeKey(left);
    const rightKey = edgeKey(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });

  const nodeTypes = new Map<string, string>();
  const nodeIdentityCount = new Map<string, number>();
  for (const node of nodes) {
    const identity = safeSourceIdentity(node.id);
    if (identity.safe)
      nodeIdentityCount.set(identity.text, (nodeIdentityCount.get(identity.text) ?? 0) + 1);
  }
  const duplicateReported = new Set<string>();
  const budget = new TraversalBudget();
  let entryCount = 0;
  let exitCount = 0;
  const exits: { path: string; sourceId: string; data: JsonObject }[] = [];

  for (const [index, node] of nodes.entries()) {
    const nodePath = `/source/coze/export/nodes/${stableIndex(index)}`;
    const identity = safeSourceIdentity(node.id);
    let elementId = fallbackElementId(identity.text, nodePath);
    if (!budget.enter(nodePath, elementId, 1, items)) return;
    let mappable = true;
    if (!identity.safe) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/id`,
          elementId,
          'Node must declare a bounded identity.'
        )
      );
      mappable = false;
    } else {
      elementId = identity.text;
    }
    const type = readStringField(node, 'type');
    if (type === undefined) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/type`,
          elementId,
          'Node must declare its type.'
        )
      );
      mappable = false;
    }
    const data = readObjectField(node, 'data');
    if (data === undefined) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/data`,
          elementId,
          'Node must declare its data.'
        )
      );
      mappable = false;
    } else {
      if (!requireKnownKeys(data, DATA_KEYS)) throw invalid('source_schema_invalid');
      const nodeMeta = readObjectField(data, 'nodeMeta');
      if (nodeMeta !== undefined && !requireKnownKeys(nodeMeta, NODE_META_KEYS))
        throw invalid('source_schema_invalid');
    }
    const blocks = node.blocks;
    if (blocks === undefined || blocks === null) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          `${nodePath}/blocks`,
          elementId,
          'Node must declare its blocks inventory.'
        )
      );
      mappable = false;
    } else if (!Array.isArray(blocks)) {
      throw invalid('source_schema_invalid');
    }
    const duplicateIdentity = identity.safe && (nodeIdentityCount.get(identity.text) ?? 0) > 1;
    if (duplicateIdentity && !duplicateReported.has(identity.text)) {
      duplicateReported.add(identity.text);
      appendResolution(
        items,
        resolution(
          'source_node_duplicate',
          `${nodePath}/id`,
          identity.text,
          'Source node identity must be unique.'
        )
      );
    }
    if (identity.safe && type !== undefined && !duplicateIdentity)
      nodeTypes.set(identity.text, type);
    let versionSupported = true;
    if (node.version === undefined || node.version === null) {
      appendResolution(
        items,
        resolution(
          'source_node_version_required',
          `${nodePath}/version`,
          elementId,
          'Node must declare the pinned schema version.'
        )
      );
      versionSupported = false;
    } else if (node.version !== 'v1') {
      if (typeof node.version !== 'string') throw invalid('source_schema_invalid');
      appendResolution(
        items,
        resolution(
          'source_node_version_unsupported',
          `${nodePath}/version`,
          elementId,
          'Node schema version is outside the explicit conversion set.'
        )
      );
      versionSupported = false;
    }
    if (Array.isArray(blocks)) {
      for (const [blockIndex, block] of blocks.entries()) {
        inspectCompositeBlock(
          `${nodePath}/blocks/${stableIndex(blockIndex)}`,
          block,
          1,
          budget,
          items
        );
        if (budget.limited) return;
      }
    }
    if (type === undefined) {
      if (data !== undefined) mapUnsupportedData(nodePath, elementId, data, budget, items);
      if (budget.limited) return;
      continue;
    }
    if (duplicateIdentity || !versionSupported || !mappable) {
      if (type === '3') {
        appendResolution(
          items,
          resolution(
            'source_node_llm_unsupported',
            nodePath,
            elementId,
            'LLM nodes require an explicit platform model binding.'
          )
        );
      } else if (type === '8') {
        appendResolution(
          items,
          resolution(
            'source_node_condition_unsupported',
            nodePath,
            elementId,
            'Condition nodes require explicit native predicates and branches.'
          )
        );
      }
      if (data !== undefined) mapUnsupportedData(nodePath, elementId, data, budget, items);
      if (budget.limited) return;
      continue;
    }
    switch (type) {
      case '1':
        entryCount += 1;
        if (data !== undefined) mapEntry(nodePath, identity.text, data, mapping, items);
        break;
      case '2':
        exitCount += 1;
        if (data !== undefined) exits.push({ path: nodePath, sourceId: identity.text, data });
        break;
      case '31':
        // Connectivity is checked after the complete edge set is known.
        break;
      case '3':
        appendResolution(
          items,
          resolution(
            'source_node_llm_unsupported',
            nodePath,
            identity.text,
            'LLM nodes require an explicit platform model binding.'
          )
        );
        mapUnsupportedData(nodePath, identity.text, data, budget, items);
        break;
      case '8':
        appendResolution(
          items,
          resolution(
            'source_node_condition_unsupported',
            nodePath,
            identity.text,
            'Condition nodes require explicit native predicates and branches.'
          )
        );
        mapUnsupportedData(nodePath, identity.text, data, budget, items);
        break;
      default:
        appendResolution(
          items,
          resolution(
            'source_node_unsupported',
            nodePath,
            identity.text,
            'Source node type is outside the explicit conversion set.'
          )
        );
        mapUnsupportedData(nodePath, identity.text, data, budget, items);
        break;
    }
    if (budget.limited) return;
  }
  for (const exit of exits) mapExit(exit.path, exit.sourceId, exit.data, mapping, items);
  if (entryCount !== 1) {
    appendResolution(
      items,
      resolution(
        'source_entry_cardinality_unsupported',
        '/source/coze/export/nodes',
        'entry',
        'Source graph must contain exactly one Entry node.'
      )
    );
    mapping.startSourceId = '';
  }
  if (exitCount !== 1) {
    appendResolution(
      items,
      resolution(
        'source_exit_cardinality_unsupported',
        '/source/coze/export/nodes',
        'exit',
        'Source graph must contain exactly one Exit node.'
      )
    );
    mapping.endSourceId = '';
    mapping.endInputName = '';
  }

  let supportedDirectEdges = 0;
  for (const [index, edge] of edges.entries()) {
    const edgePath = `/source/coze/export/edges/${stableIndex(index)}`;
    const source = safeSourceIdentity(edge.sourceNodeID);
    const target = safeSourceIdentity(edge.targetNodeID);
    const edgeElementId = externalWorkflowNativeNodeId('coze', edgeKey(edge));
    if (!budget.enter(edgePath, edgeElementId, 1, items)) return;
    if (!source.safe || !target.safe) {
      appendResolution(
        items,
        resolution(
          'source_schema_required',
          edgePath,
          edgeElementId,
          'Edge must declare bounded sourceNodeID and targetNodeID fields.'
        )
      );
      continue;
    }
    const sourcePort = stringValue(readStringField(edge, 'sourcePortID'));
    const targetPort = stringValue(readStringField(edge, 'targetPortID'));
    if (nodeTypes.get(source.text) === '31' || nodeTypes.get(target.text) === '31') {
      appendResolution(
        items,
        resolution(
          'design_annotation_connected',
          edgePath,
          source.text,
          'Comment nodes may be ignored only when they have no edge.'
        )
      );
      continue;
    }
    if (nodeTypes.get(source.text) === '8' && sourcePort !== '') {
      appendResolution(
        items,
        resolution(
          'source_branch_port_unsupported',
          `${edgePath}/sourcePortID`,
          source.text,
          'Branch ports require an explicit native predicate mapping.'
        )
      );
    }
    if (
      source.text === mapping.startSourceId &&
      target.text === mapping.endSourceId &&
      sourcePort === '' &&
      targetPort === ''
    ) {
      supportedDirectEdges += 1;
      continue;
    }
    appendResolution(
      items,
      resolution(
        'source_edge_unsupported',
        edgePath,
        edgeElementId,
        'Source edge cannot be retained without exact native endpoints and ports.'
      )
    );
  }
  mapping.directEdge = supportedDirectEdges === 1 && edges.length === 1;
  if (!mapping.directEdge) {
    appendResolution(
      items,
      resolution(
        'source_edge_cardinality_unsupported',
        '/source/coze/export/edges',
        'edge',
        'Source graph must contain exactly one direct Entry-to-Exit edge.'
      )
    );
  }

  for (const node of nodes) {
    const identity = safeSourceIdentity(node.id);
    if (!identity.safe || readStringField(node, 'type') !== '31') continue;
    const connected = edges.some(
      (edge) =>
        stringValue(readStringField(edge, 'sourceNodeID')) === identity.text ||
        stringValue(readStringField(edge, 'targetNodeID')) === identity.text
    );
    if (!connected) {
      diagnostics.push({
        code: 'design_annotation_ignored',
        path: `/source/coze/export/nodes/${identity.text}`,
        sourceElementId: identity.text,
        message: 'Detached design annotation was not added to the native graph.'
      });
    }
  }
}

/** Convert a pinned coze canvas export into an import conversion. */
export function convertCozeCanvas(
  source: WorkflowImportSource & { kind: 'coze' }
): WorkflowImportConversion {
  validateWorkflowImportEnvelope(source);
  const exportText = source.coze.export;
  let wire: unknown;
  try {
    wire = JSON.parse(exportText);
  } catch {
    throw invalid('source_schema_invalid');
  }
  if (!isObject(wire)) throw invalid('source_schema_invalid');
  let unknownField = false;
  try {
    scanCanvasWire(wire);
  } catch (error) {
    if (error instanceof UnknownFieldError) {
      unknownField = true;
    } else {
      throw error;
    }
  }
  const items: WorkflowImportResolutionItem[] = [];
  const diagnostics: ConversionDiagnostic[] = [];
  const mapping: CanvasGraphMapping = { ...emptyGraphMapping(), sourceOutputName: '' };
  if (unknownField) {
    items.push(
      resolution(
        'source_schema_unknown_field',
        '/source/coze/export',
        'schema',
        'Source export contains a field outside the pinned schema.'
      )
    );
  } else {
    mapCanvas(wire, mapping, diagnostics, items);
  }
  if (mapping.startSourceId === '') {
    mapping.endSourceId = '';
    mapping.endInputName = '';
    mapping.directEdge = false;
  }
  return buildMappedConversion({
    kind: 'coze',
    scaffold: source.coze.scaffold,
    mapping,
    exportText,
    diagnostics,
    resolutionItems: items
  });
}

export const COZE_ADAPTER_VERSION = 'coze.canvas/v1';
export { digestExportBytes };
