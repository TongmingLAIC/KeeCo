import { z } from 'zod';
import type {
  CompareExpression,
  Expression,
  ScalarValue,
  ValueSchema,
  WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import { emptyGraphWorkflow } from '@keeco/agent-platform';

const key = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
const field = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u);
const scalar = z.enum(['string', 'boolean', 'number', 'integer']);
const shape = z.union([
  scalar,
  z.record(field, scalar).refine((value) => Object.keys(value).length <= 32)
]);
const reference = z
  .string()
  .regex(/^(?:input(?:\.[A-Za-z][A-Za-z0-9_]{0,63})?|[a-z][a-z0-9-]{0,62})$/u);
const literal = z.union([z.string().max(12000), z.number().finite(), z.boolean()]);
const referenceValue = z.strictObject({ $ref: reference });
const atom = z.union([literal, referenceValue]);
const result = z.union([
  atom,
  z.record(field, atom).refine((value) => Object.keys(value).length <= 32)
]);
export const compactWorkflow = z.strictObject({
  key,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1200),
  input: shape,
  output: shape,
  steps: z
    .array(
      z.strictObject({
        id: key,
        op: z.enum(['trim', 'upper', 'lower']),
        input: atom
      })
    )
    .max(16)
    .default([]),
  branches: z
    .array(
      z.strictObject({
        when: z.strictObject({
          ref: reference,
          op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
          value: literal
        }),
        result
      })
    )
    .max(16)
    .default([]),
  otherwise: result
});

function schema(input: z.infer<typeof shape>): ValueSchema {
  if (typeof input === 'string') return { type: input, enum: [], properties: [], required: [] };
  return {
    type: 'object',
    enum: [],
    required: Object.keys(input),
    properties: Object.entries(input).map(([name, type]) => ({ name, schema: schema(type) }))
  };
}

function literalExpression(input: z.infer<typeof literal>): Expression {
  const value: ScalarValue =
    typeof input === 'string'
      ? { kind: 'string', string: input }
      : typeof input === 'boolean'
        ? { kind: 'boolean', boolean: input }
        : Number.isSafeInteger(input)
          ? { kind: 'integer', integer: input }
          : { kind: 'number', number: String(input) };
  return { kind: 'literal', literal: { value } };
}

/** Materialize native nodes; the normal compiler still authorizes all types and references. */
export function buildCompactWorkflow(draft: z.infer<typeof compactWorkflow>) {
  const workflow = emptyGraphWorkflow(draft.name);
  workflow.metadata.key = draft.key;
  workflow.metadata.description = draft.description;
  const graph = workflow.graph;
  const inputSchema = '#/schemas/Request';
  const outputSchema = '#/schemas/Response';
  workflow.interface = { inputSchemaRef: inputSchema, outputSchemaRef: outputSchema };
  workflow.triggerContract.triggers[0]!.inputSchemaRef = inputSchema;
  graph.schemas.push(
    { name: 'Request', schema: schema(draft.input) },
    { name: 'Response', schema: schema(draft.output) }
  );

  const base = {
    kindVersion: 'v1' as const,
    failurePolicy: { mode: 'fail' as const },
    inputs: [],
    outputs: []
  };
  const start: WorkflowNodeSpec = {
    ...base,
    id: 'start',
    kind: 'Start',
    config: {},
    outputs: [{ name: 'value', schemaRef: inputSchema }]
  };
  const nodes: WorkflowNodeSpec[] = [start];
  graph.controlEdges = [];
  const available = new Set<string>();
  const referenceExpression = (path: string): Expression => {
    if (path !== 'input' && !path.startsWith('input.') && !available.has(path))
      throw Error('工作流引用必须指向输入或已执行的步骤：' + path);
    return {
      kind: 'ref',
      ref: {
        reference:
          path === 'input' || path.startsWith('input.')
            ? 'start.value' + path.slice(5)
            : 'step-' + path + '.value'
      }
    };
  };
  const value = (input: z.infer<typeof atom>): Expression =>
    typeof input === 'object' ? referenceExpression(input.$ref) : literalExpression(input);
  const output = (input: z.infer<typeof result>): Expression => {
    const parsed = atom.safeParse(input);
    return parsed.success
      ? value(parsed.data)
      : {
          kind: 'object',
          object: {
            fields: Object.entries(input).map(([name, entry]) => ({ name, value: value(entry) }))
          }
        };
  };
  let tail = start.id;
  const edge = (from: string, port: string, to: string) =>
    graph.controlEdges.push({ from: { nodeId: from, port }, to: { nodeId: to, port: 'control' } });
  for (const step of draft.steps) {
    if (step.id === 'input' || available.has(step.id))
      throw Error('工作流步骤名重复或保留：' + step.id);
    const id = 'step-' + step.id;
    nodes.push({
      ...base,
      id,
      kind: 'Text',
      outputs: [{ name: 'value', schemaRef: '#/schemas/Text' }],
      config: { text: { op: step.op, input: value(step.input) } }
    });
    available.add(step.id);
    edge(tail, 'success', id);
    tail = id;
  }
  const end = (id: string, input: z.infer<typeof result>): WorkflowNodeSpec => ({
    ...base,
    id,
    kind: 'End',
    config: {},
    inputs: [{ name: 'result', schemaRef: outputSchema, expression: output(input) }]
  });
  if (draft.branches.length) {
    const route = 'route';
    edge(tail, 'success', route);
    const branches = draft.branches.map(({ when, result }, index) => {
      const name = 'case-' + (index + 1);
      const compare: CompareExpression = {
        left: referenceExpression(when.ref),
        operator: when.op,
        right: literalExpression(when.value)
      };
      edge(route, name, name);
      nodes.push(end(name, result));
      return { name, predicate: { kind: 'compare' as const, compare } };
    });
    nodes.push({
      ...base,
      id: route,
      kind: 'Condition',
      config: { condition: { selectionMode: 'firstMatch', defaultPort: 'otherwise', branches } }
    });
    edge(route, 'otherwise', 'done');
  } else edge(tail, 'success', 'done');
  nodes.push(end('done', draft.otherwise));
  graph.nodes = nodes;
  return workflow;
}
