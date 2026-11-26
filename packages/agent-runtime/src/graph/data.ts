import { z } from 'zod';
import type { NamedSchema, NodeSpec, ValueSchema } from '@keeco/contracts/graph-definition';
import {
  evaluateGraphExpression,
  evaluateGraphPredicate,
  graphScalar,
  type GraphExpressionScope
} from './expression.js';
import {
  GraphEvaluationBudget,
  GraphEvaluationError,
  chargeGraphContainer,
  chargeGraphValue,
  graphNumberIsInteger,
  graphObject,
  graphValuesEqual,
  type GraphValue
} from './value.js';

const mismatch = (path: string): never => {
  throw new GraphEvaluationError(
    'graph_schema_mismatch',
    `graph value does not satisfy schema at ${path}`
  );
};

export function graphSchemaRegistry(
  schemas: readonly NamedSchema[]
): ReadonlyMap<string, ValueSchema> {
  const registry = new Map<string, ValueSchema>();
  for (const { name, schema } of schemas) {
    const ref = `#/schemas/${name}`;
    if (registry.has(ref)) return mismatch(ref);
    registry.set(ref, schema);
  }
  return registry;
}

/** Schema conformance of a value the caller has already charged against `budget`. */
function checkGraphValue(
  value: GraphValue,
  schema: ValueSchema,
  budget: GraphEvaluationBudget,
  path: string,
  depth: number
): void {
  budget.visit(depth);
  if (value.kind === 'null' && (schema.nullable || schema.type === 'null')) {
    // Still apply enum below: nullable is not a bypass of declared allowed values.
  } else if (schema.type === 'integer') {
    if (value.kind !== 'number' || !graphNumberIsInteger(value.value)) return mismatch(path);
  } else if (schema.type !== value.kind) return mismatch(path);
  if (
    schema.enum.length &&
    !schema.enum.some((allowed) => graphValuesEqual(value, graphScalar(allowed), budget, depth + 1))
  )
    return mismatch(path);
  if (value.kind === 'string' && schema.format) {
    const valid =
      schema.format === 'date-time'
        ? z.iso.datetime({ offset: true }).safeParse(value.value).success
        : schema.format === 'duration'
          ? z.iso.duration().safeParse(value.value).success
          : schema.format === 'uri' &&
            /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/.test(value.value) &&
            URL.canParse(value.value);
    if (!valid) return mismatch(path);
  }
  if (value.kind === 'array') {
    if (!schema.items) return mismatch(path);
    value.items.forEach((item, index) =>
      checkGraphValue(item, schema.items!, budget, `${path}/${index}`, depth + 1)
    );
  }
  if (value.kind === 'object') {
    const properties = new Map(schema.properties.map(({ name, schema }) => [name, schema]));
    if (properties.size !== schema.properties.length) return mismatch(path);
    for (const required of schema.required)
      if (!Object.hasOwn(value.fields, required)) return mismatch(`${path}/${required}`);
    for (const [name, item] of Object.entries(value.fields)) {
      const property = properties.get(name);
      if (!property) return mismatch(`${path}/${name}`);
      checkGraphValue(item, property, budget, `${path}/${name}`, depth + 1);
    }
  }
}

export function validateGraphValue(
  value: GraphValue,
  schema: ValueSchema,
  budget = new GraphEvaluationBudget(),
  path = '$'
): void {
  chargeGraphValue(value, budget);
  checkGraphValue(value, schema, budget, path, 0);
}

/** `value` was already charged against `budget` by evaluation or by its enclosing envelope. */
function validatePort(
  value: GraphValue,
  reference: string,
  schemas: ReadonlyMap<string, ValueSchema>,
  budget: GraphEvaluationBudget,
  path: string
): void {
  const schema = schemas.get(reference);
  if (!schema) return mismatch(reference);
  checkGraphValue(value, schema, budget, path, 0);
}

export function evaluateGraphInputs(
  node: NodeSpec,
  scope: GraphExpressionScope,
  schemas: ReadonlyMap<string, ValueSchema>,
  budget = new GraphEvaluationBudget()
): GraphValue {
  return graphObject(
    node.inputs.map((input) => {
      const value = evaluateGraphExpression(input.expression, scope, budget);
      validatePort(value, input.schemaRef, schemas, budget, `${node.id}/inputs/${input.name}`);
      return [input.name, value] as const;
    })
  );
}

/** Every output port is mandatory; an optional property inside a port is a separate fact. */
export function validateGraphOutputs(
  node: NodeSpec,
  value: GraphValue,
  schemas: ReadonlyMap<string, ValueSchema>,
  budget = new GraphEvaluationBudget()
): void {
  // The envelope's charge already contains every port at its true size.
  chargeGraphValue(value, budget);
  if (value.kind !== 'object' || Object.keys(value.fields).length !== node.outputs.length)
    return mismatch(`${node.id}/outputs`);
  const names = new Set<string>();
  for (const output of node.outputs) {
    if (names.has(output.name) || !Object.hasOwn(value.fields, output.name))
      return mismatch(`${node.id}/outputs/${output.name}`);
    names.add(output.name);
    validatePort(
      value.fields[output.name]!,
      output.schemaRef,
      schemas,
      budget,
      `${node.id}/outputs/${output.name}`
    );
  }
}

const namedInputKinds = new Set<NodeSpec['kind']>([
  'PluginCall',
  'WebhookCall',
  'SendEmail',
  'SendMessage',
  'DocumentOperation',
  'SpreadsheetOperation',
  'KnowledgeRetrieve'
]);

/** Match the original named-input versus single-value envelopes without dropping bindings. */
export function materializeGraphInput(
  node: NodeSpec,
  incoming: GraphValue,
  scope: GraphExpressionScope,
  schemas: ReadonlyMap<string, ValueSchema>,
  budget = new GraphEvaluationBudget()
): GraphValue {
  if (!node.inputs.length) {
    chargeGraphValue(incoming, budget);
    return incoming;
  }
  const inputs = evaluateGraphInputs(node, scope, schemas, budget);
  if (inputs.kind !== 'object') return mismatch(node.id);
  return node.inputs.length === 1 && !namedInputKinds.has(node.kind)
    ? inputs.fields[node.inputs[0]!.name]!
    : inputs;
}

export interface GraphDataNodeResult {
  readonly outputs: GraphValue;
  readonly controlPorts: readonly string[];
}

/** Pure value/control nodes only. External actions are never reported as completed here. */
export function executeGraphDataNode(
  node: NodeSpec,
  incoming: GraphValue,
  scope: GraphExpressionScope,
  schemas: ReadonlyMap<string, ValueSchema>,
  budget = new GraphEvaluationBudget()
): GraphDataNodeResult {
  // A Transform reads only its expression, so the envelope that reached it is not an input.
  const input =
    node.kind === 'Transform' && !node.inputs.length
      ? incoming
      : materializeGraphInput(node, incoming, scope, schemas, budget);
  const singleOutput = (value: GraphValue): GraphDataNodeResult => {
    if (node.outputs.length !== 1) return mismatch(`${node.id}/outputs`);
    const port = node.outputs[0]!;
    const outputs = graphObject([[port.name, value]]);
    // `value` was charged as passthrough input or expression result; the envelope owes only itself.
    chargeGraphContainer(outputs, budget);
    validatePort(value, port.schemaRef, schemas, budget, `${node.id}/outputs/${port.name}`);
    return { outputs, controlPorts: ['success'] };
  };
  switch (node.kind) {
    case 'Start':
    case 'Input':
    case 'Output':
      return singleOutput(input);
    case 'End':
      if (node.outputs.length) return mismatch(`${node.id}/outputs`);
      return { outputs: input, controlPorts: [] };
    case 'Transform':
      return singleOutput(evaluateGraphExpression(node.config.transform.expression, scope, budget));
    case 'Condition':
    case 'Router': {
      if (node.outputs.length) return mismatch(`${node.id}/outputs`);
      const config = node.kind === 'Condition' ? node.config.condition : node.config.router;
      if (config.selectionMode !== 'firstMatch')
        throw new GraphEvaluationError(
          'graph_expression_invalid',
          'unsupported predicate selection mode'
        );
      const branches = 'branches' in config ? config.branches : config.routes;
      const ports: string[] = [];
      for (const branch of branches) {
        if (evaluateGraphPredicate(branch.predicate, scope, budget)) {
          ports.push(branch.name);
          break;
        }
      }
      return { outputs: input, controlPorts: ports.length ? ports : [config.defaultPort] };
    }
    default:
      throw new GraphEvaluationError(
        'graph_node_unsupported',
        `node ${node.kind} requires its execution owner`
      );
  }
}
