import type { Expression, ValueSchema } from '@keeco/contracts/graph-definition';
import { validateGraphValue } from './data.js';
import { graphScalar } from './expression.js';
import { graphNumberIsInteger } from './value.js';
import { GraphPlanBudget, planFail } from './plan-types.js';

export interface GraphStaticShape {
  kind: ValueSchema['type'];
  properties?: ReadonlyMap<string, { type: GraphStaticType; required: boolean }>;
  /** Empty means a statically empty array, not an untyped array. */
  items?: GraphStaticType;
  schema?: ValueSchema;
}
export type GraphStaticType = readonly GraphStaticShape[];
export type GraphStaticLocals = ReadonlyMap<string, GraphStaticType>;
export type GraphReferenceResolver = (reference: string, path: string) => GraphStaticType;

export const scalarType = (kind: ValueSchema['type']): GraphStaticType => [{ kind }];
export const arrayType = (items: GraphStaticType): GraphStaticType => [{ kind: 'array', items }];
export const objectType = (
  fields: readonly { name: string; type: GraphStaticType }[]
): GraphStaticType => [
  {
    kind: 'object',
    properties: new Map(fields.map(({ name, type }) => [name, { type, required: true }]))
  }
];

export function schemaType(schema: ValueSchema, budget: GraphPlanBudget): GraphStaticType {
  budget.spend();
  const shape: GraphStaticShape = { kind: schema.type, schema };
  if (schema.type === 'object') {
    shape.properties = new Map(
      schema.properties.map(({ name, schema: property }) => [
        name,
        { type: schemaType(property, budget), required: schema.required.includes(name) }
      ])
    );
  }
  if (schema.type === 'array' && schema.items) shape.items = schemaType(schema.items, budget);
  return schema.nullable && schema.type !== 'null' && !schema.enum.length
    ? [shape, { kind: 'null' }]
    : [shape];
}

function typeMismatch(path: string): never {
  return planFail('graph_plan_type', path, '表达式无法满足声明的类型');
}

export function selectStaticType(
  source: GraphStaticType,
  properties: readonly string[],
  budget: GraphPlanBudget,
  path: string
): GraphStaticType {
  let current = source;
  for (const name of properties) {
    const selected: GraphStaticShape[] = [];
    for (const shape of current) {
      budget.spend();
      if (shape.kind !== 'object') return typeMismatch(path);
      const field = shape.properties?.get(name);
      if (!field) return planFail('graph_plan_scope', path, `未声明的属性 '${name}'`);
      selected.push(...field.type);
      if (!field.required) selected.push({ kind: 'null' });
    }
    current = selected;
  }
  return current;
}

/** Shape compatibility is static; enum/format refinements are also enforced at runtime. */
export function assertStaticType(
  actual: GraphStaticType,
  expected: ValueSchema,
  budget: GraphPlanBudget,
  path: string
): void {
  const accepted = schemaType(expected, budget);
  const assignable = (left: GraphStaticShape, right: GraphStaticShape): boolean => {
    budget.spend();
    if (left.kind !== right.kind && !(left.kind === 'integer' && right.kind === 'number'))
      return false;
    // Literal/enumerated scalar domains can be checked without running a graph.
    if (left.schema?.enum.length && right.schema) {
      for (const literal of left.schema.enum) {
        budget.spend();
        try {
          validateGraphValue(graphScalar(literal), right.schema);
        } catch {
          return false;
        }
      }
    }
    if (left.kind === 'array') {
      if (!left.items) return false;
      if (left.items.length === 0) return true;
      return (
        Boolean(right.items) &&
        left.items.every((item) => right.items!.some((target) => assignable(item, target)))
      );
    }
    if (left.kind === 'object') {
      for (const [name, field] of right.properties ?? []) {
        budget.spend();
        if (field.required && !left.properties?.get(name)?.required) return false;
      }
      for (const [name, field] of left.properties ?? []) {
        budget.spend();
        const target = right.properties?.get(name);
        if (
          !target ||
          !field.type.every((item) => target.type.some((type) => assignable(item, type)))
        )
          return false;
      }
    }
    return true;
  };
  if (!actual.every((shape) => accepted.some((target) => assignable(shape, target))))
    typeMismatch(path);
}

export function requireStaticKind(
  type: GraphStaticType,
  kind: ValueSchema['type'],
  path: string
): void {
  if (type.some((shape) => shape.kind !== kind && !(kind === 'number' && shape.kind === 'integer')))
    typeMismatch(path);
}

export function inferGraphExpression(
  expression: Expression,
  resolve: GraphReferenceResolver,
  locals: GraphStaticLocals,
  budget: GraphPlanBudget,
  path: string
): GraphStaticType {
  budget.spend();
  const infer = (value: Expression, suffix: string, scope = locals) =>
    inferGraphExpression(value, resolve, scope, budget, `${path}/${suffix}`);
  switch (expression.kind) {
    case 'literal': {
      const value = expression.literal.value;
      const schema: ValueSchema = { type: value.kind, enum: [value], properties: [], required: [] };
      return [
        {
          kind:
            value.kind === 'number' && graphNumberIsInteger(value.number) ? 'integer' : value.kind,
          schema
        }
      ];
    }
    case 'ref': {
      const reference = expression.ref.reference.trim();
      const [name, ...parts] = reference.split('.');
      if (!name || parts.some((part) => !part)) return typeMismatch(path);
      const local = locals.get(name);
      return local ? selectStaticType(local, parts, budget, path) : resolve(reference, path);
    }
    case 'object': {
      const names = expression.object.fields.map(({ name }) => name);
      if (new Set(names).size !== names.length) return typeMismatch(path);
      return objectType(
        expression.object.fields.map(({ name, value }, index) => ({
          name,
          type: infer(value, `object/fields/${index}/value`)
        }))
      );
    }
    case 'array':
      return arrayType(
        expression.array.items.flatMap((value, index) => infer(value, `array/items/${index}`))
      );
    case 'select':
      if (!expression.select.path.length) return typeMismatch(path);
      return selectStaticType(
        infer(expression.select.source, 'select/source'),
        expression.select.path,
        budget,
        path
      );
    case 'coalesce': {
      const candidates = expression.coalesce.values.map((value, index) =>
        infer(value, `coalesce/values/${index}`)
      );
      const result: GraphStaticShape[] = [];
      let canReach = true;
      for (const type of candidates) {
        if (canReach) result.push(...type.filter(({ kind }) => kind !== 'null'));
        canReach &&= type.some(({ kind }) => kind === 'null');
      }
      if (canReach) result.push({ kind: 'null' });
      return result;
    }
    case 'compare': {
      const left = infer(expression.compare.left, 'compare/left');
      const right = infer(expression.compare.right, 'compare/right');
      if (expression.compare.operator !== 'eq' && expression.compare.operator !== 'ne') {
        const numeric = (type: GraphStaticType) =>
          type.length && type.every(({ kind }) => kind === 'integer' || kind === 'number');
        if (!(numeric(left) && numeric(right))) {
          requireStaticKind(left, 'string', path);
          requireStaticKind(right, 'string', path);
        }
      }
      return scalarType('boolean');
    }
    case 'boolean':
      expression.boolean.operands.forEach((value, index) =>
        requireStaticKind(infer(value, `boolean/operands/${index}`), 'boolean', path)
      );
      return scalarType('boolean');
    case 'map': {
      const source = infer(expression.map.source, 'map/source');
      requireStaticKind(source, 'array', path);
      if (expression.map.itemName === 'index') return typeMismatch(path);
      const scope = new Map(locals);
      scope.set(
        expression.map.itemName,
        source.flatMap((shape) => shape.items ?? [])
      );
      scope.set('index', scalarType('integer'));
      const result = infer(expression.map.value, 'map/value', scope);
      return arrayType(source.every((shape) => shape.items?.length === 0) ? [] : result);
    }
  }
}

/** Loop locals have schema contracts; unions are checked against consumers directly. */
export function staticTypeSchema(type: GraphStaticType, path: string): ValueSchema {
  const variants = type.filter(({ kind }) => kind !== 'null');
  const kinds = new Set(variants.map(({ kind }) => kind));
  if (kinds.size > 1 && ![...kinds].every((kind) => kind === 'number' || kind === 'integer'))
    return typeMismatch(path);
  const kind = kinds.has('number') ? 'number' : (variants[0]?.kind ?? 'null');
  const first = variants[0];
  // Preserve actual schema where possible; derived composite unions stay in the analyzer.
  if (variants.length === 1 && first?.schema)
    return { ...first.schema, nullable: type.some(({ kind }) => kind === 'null') };
  const base: ValueSchema = {
    type: kind,
    nullable: type.some(({ kind }) => kind === 'null'),
    enum: [],
    properties: [],
    required: []
  };
  if (kind === 'array')
    base.items = staticTypeSchema(
      variants.flatMap((shape) => shape.items ?? []),
      path
    );
  if (kind === 'object') {
    const names = new Set(variants.flatMap((shape) => [...(shape.properties?.keys() ?? [])]));
    for (const name of names) {
      const fields = variants.map((shape) => shape.properties?.get(name));
      base.properties.push({
        name,
        schema: staticTypeSchema(
          fields.flatMap((field) => field?.type ?? []),
          path
        )
      });
      if (fields.every((field) => field?.required)) base.required.push(name);
    }
  }
  return base;
}
