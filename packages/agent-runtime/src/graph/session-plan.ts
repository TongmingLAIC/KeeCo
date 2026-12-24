import {
  parseSessionPlan,
  sessionPlanCalls,
  sessionPlanReferences,
  sessionPlanTests,
  type SessionPlan,
  type SessionPlanArgument,
  type SessionPlanCall,
  type SessionPlanCompute,
  type SessionPlanOperation,
  type SessionPlanOperations
} from '@keeco/contracts';
import type {
  ControlEdge,
  Expression,
  ValueSchema,
  WorkflowNodeSpec,
  WorkflowSpec
} from '@keeco/contracts/graph-definition';
import { parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';
import { executionValueDigest, type BoundTool } from '../execution/binding.js';
import { compileGraphSource } from './compile.js';

type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = (code: string, detail: string): never => {
  throw new Error(`session_plan_${code}:${detail}`);
};

const object = (fields: Record<string, ValueSchema>): ValueSchema => ({
  type: 'object',
  enum: [],
  required: Object.keys(fields),
  properties: Object.entries(fields).map(([name, schema]) => ({ name, schema }))
});
const ref = (reference: string): Expression => ({ kind: 'ref', ref: { reference } });
const record = (fields: Record<string, Expression>): Expression => ({
  kind: 'object',
  object: { fields: Object.entries(fields).map(([name, value]) => ({ name, value })) }
});
const port = (field: string) => field.toLowerCase();

const alternatives = (schema: Schema): Schema[] => {
  const branches = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(branches)) return branches.filter(isSchema).flatMap(alternatives);
  return Array.isArray(schema.type)
    ? schema.type.map((type) => ({ ...schema, type: String(type) }))
    : [schema];
};
/** The JSON types a declaration allows. Empty when it leaves the type open. */
function typesOf(schema: Schema): string[] {
  const types = alternatives(schema).map(({ type }) => type);
  return types.every((type) => typeof type === 'string') ? (types as string[]) : [];
}
const propertiesOf = (schema: Schema): Record<string, Schema> => {
  const shape = alternatives(schema).find(({ type }) => type === 'object');
  return isSchema(shape?.properties) ? (shape.properties as Record<string, Schema>) : {};
};
const isRequired = (schema: Schema, name: string) =>
  alternatives(schema).some(
    ({ required }) => Array.isArray(required) && (required as unknown[]).includes(name)
  );

/** The graph type of a declared value. Alternatives other than null have no graph type. */
function valueSchema(schema: Schema, path: string): ValueSchema {
  const branches = alternatives(schema);
  const [node, ...others] = branches.filter(({ type }) => type !== 'null');
  if (!node || others.length || typeof node.type !== 'string')
    return refuse('field_unsupported', `${path}. Its declared structure is not a single type.`);
  const nullable = branches.length > 1 ? { nullable: true } : {};
  const base = { ...nullable, enum: [], properties: [], required: [] };
  if (['string', 'boolean', 'integer', 'number'].includes(node.type))
    return { ...base, type: node.type as ValueSchema['type'] };
  if (node.type === 'array' && isSchema(node.items))
    return { ...base, type: 'array', items: valueSchema(node.items, `${path}[]`) };
  const fields = Object.entries(propertiesOf(node));
  if (node.type !== 'object' || !fields.length)
    return refuse('field_unsupported', `${path}. Its fields are not declared.`);
  return {
    ...base,
    type: 'object',
    properties: fields.map(([name, child]) => ({
      name,
      schema: valueSchema(child, `${path}.${name}`)
    })),
    required: fields.flatMap(([name]) => (isRequired(node, name) ? [name] : []))
  };
}

interface Source {
  reference: string;
  schema: Schema;
  /** A value that may be absent when the plan runs. */
  optional: boolean;
  /** The outside service the value came from, if any. */
  service: string | null;
}

function select(source: Source, path: readonly string[], label: string): Source {
  return path.reduce((current, name) => {
    const fields = propertiesOf(current.schema);
    if (!Object.hasOwn(fields, name))
      return refuse(
        'unknown_field',
        `${label}. ${name} is not declared here; the fields are: ${Object.keys(fields).join(', ') || 'none'}.`
      );
    return {
      ...current,
      reference: `${current.reference}.${name}`,
      schema: fields[name]!,
      optional:
        current.optional ||
        !isRequired(current.schema, name) ||
        typesOf(current.schema).includes('null')
    };
  }, source);
}

const closed = (properties: Schema, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required
});

/** One entry of the list `path` names, where a path through lists joins them. */
function entryOf(schema: Schema, path: string, label: string): Source {
  let lists = 0;
  const entry = (source: Source): Source => {
    const items = alternatives(source.schema).find(({ type }) => type === 'array')?.items;
    if (!isSchema(items)) return source;
    lists++;
    return entry({ ...source, schema: items, optional: false });
  };
  const row = path.split('.').reduce((source, name) => entry(select(source, [name], label)), {
    reference: label,
    schema,
    optional: false,
    service: null
  } as Source);
  return lists ? row : refuse('list_required', `${label}. ${path} is not a list.`);
}

function computedSchema(spec: SessionPlanCompute, result: Schema, label: string): Schema {
  const row = entryOf(result, spec.list, label);
  if (spec.count) return { type: 'integer' };
  const column = spec.sum ?? spec.min ?? spec.max;
  if (column) {
    const types = typesOf(select(row, column.split('.'), label).schema).filter(
      (type) => type !== 'null'
    );
    const accepted = spec.sum ? ['integer', 'number'] : ['integer', 'number', 'string'];
    if (types.length !== 1 || !accepted.includes(types[0]!))
      refuse('type_mismatch', `${label} takes a field of type ${accepted.join(' or ')}.`);
    return spec.sum ? { type: 'number' } : { type: [types[0], 'null'] };
  }
  return {
    type: 'array',
    items: spec.fields
      ? closed(
          Object.fromEntries(spec.fields.map((name) => [name, select(row, [name], label).schema])),
          spec.fields.filter((name) => isRequired(row.schema, name))
        )
      : row.schema
  };
}

function callOutput(call: SessionPlanCall, operation: SessionPlanOperation): Schema {
  if (!call.each) return operation.outputSchema;
  const inputs = propertiesOf(operation.inputSchema);
  const perItem = Object.keys(call.args).filter((name) => 'item' in call.args[name]!);
  return closed({
    items: {
      type: 'array',
      items: closed({
        ...(perItem.length
          ? { input: closed(Object.fromEntries(perItem.map((name) => [name, inputs[name]]))) }
          : {}),
        output: operation.outputSchema
      })
    }
  });
}

/** What a call yields to later steps: its declared output or one entry per item, and its computed values. */
export function sessionPlanOutput(call: SessionPlanCall, operation: SessionPlanOperation): Schema {
  const result = callOutput(call, operation);
  const computed = Object.entries(call.compute ?? {});
  if (!computed.length) return result;
  const fields = propertiesOf(result);
  for (const [name] of computed)
    if (Object.hasOwn(fields, name))
      refuse(
        'compute_conflict',
        `${call.id}.${name}. The result already has a field of this name.`
      );
  return closed(
    {
      ...fields,
      ...Object.fromEntries(
        computed.map(([name, spec]) => [name, computedSchema(spec, result, `${call.id}.${name}`)])
      )
    },
    [
      ...Object.keys(fields).filter((name) => isRequired(result, name)),
      ...computed.map(([name]) => name)
    ]
  );
}

export function compileSessionPlan(
  raw: SessionPlan,
  tools: readonly BoundTool[],
  operations: SessionPlanOperations
) {
  const proposal = parseSessionPlan(raw);
  const nodes: WorkflowNodeSpec[] = [];
  const edges: ControlEdge[] = [];
  const text: ValueSchema = { type: 'string', enum: [], properties: [], required: [] };
  const schemas = [{ name: 'Text', schema: text }];
  const pins = new Map<string, BoundTool>();
  const base = (id: string) => ({
    id,
    kindVersion: 'v1' as const,
    inputs: [],
    outputs: [],
    failurePolicy: { mode: 'fail' as const }
  });
  const edge = (from: string, to: string, outlet = 'success', input = 'control') =>
    edges.push({ from: { nodeId: from, port: outlet }, to: { nodeId: to, port: input } });
  const typed = (name: string, schema: ValueSchema) => {
    schemas.push({ name, schema });
    return `#/schemas/${name}`;
  };
  const typeOf = (source: Source, label: string): ValueSchema => ({
    ...valueSchema(source.schema, label),
    ...(source.optional ? { nullable: true } : {})
  });

  // Only what a later step reads is kept in the graph.
  const used = new Map<string, Set<string>>();
  const use = (reference: string) => {
    const [id, field] = reference.split('.');
    if (field) used.set(id!, (used.get(id!) ?? new Set()).add(field));
  };
  for (const { call } of sessionPlanCalls(proposal)) sessionPlanReferences(call).forEach(use);
  for (const step of proposal.steps)
    if ('parallel' in step)
      for (const path of Object.values(step.join.export)) use(path.slice(path.indexOf('.') + 1));
  proposal.return.forEach(use);

  type Scope = Map<string, Source & { call?: true }>;
  const resolve = (scope: Scope, reference: string): Source => {
    const [name, ...path] = reference.split('.');
    const entry = scope.get(name!);
    if (!entry || (entry.call && !path.length))
      return refuse(
        'unavailable_reference',
        `${reference}. Use "Node.field" of an earlier call in the same branch, or a join export name.`
      );
    const { call: _call, ...source } = entry;
    return select(source, path, reference);
  };
  let count = 0;
  const addCall = (call: SessionPlanCall, scope: Scope) => {
    const pin = tools.find((tool) => tool.capability === call.op);
    if (
      !pin ||
      pin.capabilityVersion === 'unresolved' ||
      pin.plugin ||
      pin.workflow ||
      pin.cordis ||
      pin.application ||
      pin.applicationAgent
    )
      return refuse('operation_unbound', call.op);
    const operation =
      operations[call.op] ??
      refuse('operation_unsupported', `${call.op} is not a read with a declared result.`);
    pins.set(call.op, pin);
    const service = pin.connector?.connectorId ?? null;
    const parameters = propertiesOf(operation.inputSchema);
    const item = call.each
      ? ((): Source => {
          const list = resolve(scope, call.each.from);
          const items = alternatives(list.schema).find(({ type }) => type === 'array')?.items;
          return isSchema(items) &&
            (Object.keys(propertiesOf(items)).length ||
              ['string', 'integer', 'number', 'boolean'].includes(String(items.type)))
            ? { ...list, schema: items, optional: false }
            : refuse(
                'each_requires_list',
                `${call.id}. ${call.each.from} is not a list of records or scalar values.`
              );
        })()
      : null;
    const typesFit = (from: readonly string[], to: readonly string[]) =>
      !from.length ||
      !to.length ||
      from.some((type) => to.includes(type) || (type === 'integer' && to.includes('number')));
    const check = (value: SessionPlanArgument, target: Schema, label: string, sent = false) => {
      const accepted = typesOf(target);
      if ('input' in value || 'literal' in value) {
        if ('input' in value && !Object.hasOwn(proposal.inputs, value.input))
          refuse('unknown_input', value.input);
        const fixed = 'input' in value ? proposal.inputs[value.input]! : value.literal;
        if (!typesFit([Number.isInteger(fixed) ? 'integer' : typeof fixed], accepted))
          refuse('type_mismatch', `${label} takes ${accepted.join(' or ')}.`);
        return;
      }
      const source =
        'from' in value
          ? resolve(scope, value.from)
          : item
            ? value.item === '$'
              ? item.schema.type === 'object'
                ? refuse('field_unsupported', label + ' requires a field of the record.')
                : item
              : select(item, value.item.split('.'), `${label} item ${value.item}`)
            : refuse('item_requires_each', label);
      if (!typesFit(typesOf(source.schema), accepted))
        refuse(
          'type_mismatch',
          `${label} takes ${accepted.join(' or ')}, not ${typesOf(source.schema).join(' or ')}.`
        );
      if (sent && service && source.service !== service)
        refuse(
          'transfer_unsupported',
          `${label}. A plan does not send data from one application to ${service}. Return the value and call ${call.op} directly.`
        );
    };
    for (const [name, value] of Object.entries(call.args))
      check(
        value,
        parameters[name] ??
          refuse(
            'unknown_argument',
            `${call.id}.${name}. ${call.op} takes: ${Object.keys(parameters).join(', ') || 'no arguments'}.`
          ),
        `${call.id}.${name}`,
        true
      );
    for (const name of Object.keys(parameters))
      if (isRequired(operation.inputSchema, name) && !Object.hasOwn(call.args, name))
        refuse('missing_argument', `${call.id}.${name}`);
    const checkTests = (where: SessionPlanCompute['where'], row: Source, label: string) => {
      for (const { field, test, value } of sessionPlanTests(where)) {
        const target = select(row, field.split('.'), label).schema;
        const name = `${label}.${field}`;
        if (test === 'exists') continue;
        const ordered = ['gt', 'gte', 'lt', 'lte'].includes(test);
        if (
          (ordered || test === 'contains') &&
          !typesFit(typesOf(target), ordered ? ['string', 'number'] : ['string'])
        )
          refuse('type_mismatch', `${name} has no ${test} comparison.`);
        if (test !== 'in') check(value, target, name);
        else if (Array.isArray(value))
          for (const literal of value) check({ literal }, target, name);
        else {
          const items = alternatives(resolve(scope, value.from).schema).find(
            ({ type }) => type === 'array'
          )?.items;
          if (!isSchema(items) || !typesFit(typesOf(items), typesOf(target)))
            refuse('type_mismatch', `${name}. ${value.from} is not a list of its values.`);
        }
      }
    };
    if (call.each) checkTests(call.each.where, item!, `${call.id}.where`);
    const result: Source = {
      reference: 'op' + ++count,
      schema: operation.outputSchema,
      optional: false,
      service
    };
    for (const [name, value] of Object.entries(call.expect ?? {}))
      check(
        value,
        select(result, name.split('.'), `${call.id}.expect`).schema,
        `${call.id}.expect.${name}`
      );

    const id = result.reference;
    for (const [name, spec] of Object.entries(call.compute ?? {})) {
      const label = `${call.id}.${name}`;
      checkTests(spec.where, entryOf(callOutput(call, operation), spec.list, label), label);
    }
    const yielded = sessionPlanOutput(call, operation);
    const outputs = [...(used.get(call.id) ?? [])].sort().map((field) => {
      const source = select({ ...result, schema: yielded }, [field], `${call.id}.${field}`);
      return {
        name: port(field),
        schemaRef: typed(
          `Output${count}${port(field).replace(/[^a-z0-9]/g, '')}`,
          typeOf(source, `${call.id}.${field}`)
        )
      };
    });
    if (new Set(outputs.map(({ name }) => name)).size !== outputs.length)
      refuse('field_unsupported', `${call.id}. Two of its fields differ only by letter case.`);
    nodes.push({
      ...base(id),
      // The ledger redelivers a read whose worker was lost under the same call.
      failurePolicy: { mode: 'fail', maxAttempts: 3 },
      kind: 'PluginCall',
      inputs: sessionPlanReferences(call).map((reference, index) => {
        const source = resolve(scope, reference);
        return {
          name: 'v' + index,
          schemaRef: typed(`Input${count}v${index}`, typeOf(source, reference)),
          expression: reading(source)
        };
      }),
      outputs,
      config: {
        pluginCall: { pluginBindingId: 'sessions', operation: operationName(call.op) }
      }
    });
    if (scope.has(call.id)) refuse('duplicate_or_excess_node', call.id);
    scope.set(call.id, { ...result, schema: yielded, call: true });
    return id;
  };
  // A field is held under its port name; the rest of a reference keeps its case.
  const reading = (source: Source) => {
    const [node, field, ...path] = source.reference.split('.');
    return /^op\d+$/.test(node!) && field
      ? ref([node, port(field), ...path].join('.'))
      : ref(source.reference);
  };

  nodes.push({
    ...base('start'),
    kind: 'Start',
    outputs: [{ name: 'value', schemaRef: '#/schemas/Text' }],
    config: {}
  });
  const scope: Scope = new Map();
  let tail = 'start';
  for (const [index, step] of proposal.steps.entries()) {
    if (!('parallel' in step)) {
      const id = addCall(step, scope);
      edge(tail, id);
      tail = id;
      continue;
    }
    const fork = 'fork_' + index,
      join = 'join_' + index,
      branches = Object.keys(step.parallel).sort();
    const outlet = (branch: string) => 'b' + branches.indexOf(branch);
    const joined: Record<string, ValueSchema> = {};
    const sources = [];
    const exports = Object.entries(step.join.export);
    for (const [key, path] of exports) {
      const [branch, node] = path.split('.');
      if (
        !branch ||
        !branches.includes(branch) ||
        scope.has(key) ||
        !step.parallel[branch]!.some((call) => call.id === node)
      )
        refuse('invalid_export', key);
    }
    nodes.push({
      ...base(fork),
      kind: 'Parallel',
      config: { parallel: { branches: branches.map(outlet), joinNodeId: join } }
    });
    edge(tail, fork);
    const exported: [string, Source][] = [];
    for (const branch of branches) {
      const local: Scope = new Map(scope);
      let last = fork;
      for (const call of step.parallel[branch]!) {
        const id = addCall(call, local);
        edge(last, id, last === fork ? outlet(branch) : 'success');
        last = id;
      }
      const fields: Record<string, Expression> = {};
      const types: Record<string, ValueSchema> = {};
      for (const [key, path] of exports) {
        if (!path.startsWith(branch + '.')) continue;
        const source = resolve(local, path.slice(branch.length + 1));
        fields[key] = reading(source);
        types[key] = typeOf(source, path);
        exported.push([key, { ...source, reference: `${join}.value.${outlet(branch)}.${key}` }]);
      }
      const schema = object(types);
      const pack = 'pack_' + index + '_' + outlet(branch);
      nodes.push({
        ...base(pack),
        kind: 'Transform',
        outputs: [{ name: 'value', schemaRef: typed('Branch' + index + outlet(branch), schema) }],
        config: { transform: { expression: record(fields) } }
      });
      edge(last, pack);
      edge(pack, join, 'success', outlet(branch));
      joined[outlet(branch)] = schema;
      sources.push({ branch: outlet(branch), sourceReference: pack + '.value' });
    }
    nodes.push({
      ...base(join),
      kind: 'Join',
      outputs: [{ name: 'value', schemaRef: typed('Joined' + index, object(joined)) }],
      config: {
        join: {
          sourceNodeId: fork,
          mode: 'all',
          branches: branches.map(outlet),
          merges: [{ outputName: 'value', strategy: 'object', sources }]
        }
      }
    });
    for (const [key, source] of exported) scope.set(key, source);
    tail = join;
  }
  const fields: Record<string, Expression> = {};
  const types: Record<string, ValueSchema> = {};
  for (const key of proposal.return) {
    const label = key.replaceAll('.', '_');
    if (Object.hasOwn(fields, label)) refuse('export_conflict', label);
    const source = resolve(scope, key);
    fields[label] = reading(source);
    types[label] = typeOf(source, key);
  }
  nodes.push({
    ...base('end'),
    kind: 'End',
    inputs: [
      { name: 'result', schemaRef: typed('Result', object(types)), expression: record(fields) }
    ],
    config: {}
  });
  edge(tail, 'end');
  if (nodes.length > 64) throw new Error('session_plan_node_limit');
  const selected = [...pins.keys()].sort();
  const definition: WorkflowSpec = {
    apiVersion: 'workflow.tlaic.io/v1alpha1',
    kind: 'Workflow',
    metadata: { key: 'session-plan', name: proposal.title, tags: [] },
    interface: { inputSchemaRef: '#/schemas/Text', outputSchemaRef: '#/schemas/Result' },
    graph: {
      schemaVersion: 'workflow.tlaic.io/v1alpha1',
      entryNodeId: 'start',
      nodes,
      controlEdges: edges,
      schemas,
      limits: { maxNodeRuns: 64, maxWallTimeSeconds: 120 }
    },
    pluginBindings: [
      {
        id: 'sessions',
        pluginDependencyId: 'session_ops',
        operations: selected.map(operationName)
      }
    ],
    dependencyRequirements: [
      {
        id: 'session_ops',
        kind: 'plugin',
        revisionDigest: executionValueDigest(selected.map((op) => [pins.get(op), operations[op]]))
      }
    ],
    stateContract: { slots: [] },
    triggerContract: {
      triggers: [{ id: 'manual', kind: 'manual', inputSchemaRef: '#/schemas/Text' }]
    },
    executionRequirements: { maxNodeRuns: 64, maxWallTimeSeconds: 120, networkPolicy: 'denied' },
    evaluationPolicy: { requiredSuites: [] },
    observabilityPolicy: { traceLevel: 'node', logRetentionDays: 30, metrics: [] }
  };
  const compiled = compileGraphSource(parseWorkflowSpec(definition));
  if (!compiled.ok)
    throw new Error(
      compiled.diagnostics.map((d) => d.code + ' ' + d.path + ': ' + d.message).join('\n')
    );
  return {
    plan: compiled.plan,
    tools: selected.map((op) => pins.get(op)!),
    operations: Object.fromEntries(selected.map((op) => [op, operations[op]!])),
    digests: compiled.digests
  };
}

function operationName(op: string): string {
  return op.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}
