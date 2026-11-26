import { utf8ByteLength } from '@keeco/contracts/utf8';

/** Exact, serializable graph values. Numeric tokens never pass through a JS double. */
export const GRAPH_VALUE_CODEC_VERSION = 'keeco-graph-value/v1';

export type GraphValue =
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: string }
  | { readonly kind: 'array'; readonly items: readonly GraphValue[] }
  | { readonly kind: 'object'; readonly fields: Readonly<Record<string, GraphValue>> };

export class GraphEvaluationError extends Error {
  constructor(
    readonly code:
      | 'graph_expression_invalid'
      | 'graph_value_unresolved'
      | 'graph_evaluation_budget'
      | 'graph_value_invalid'
      | 'graph_schema_mismatch'
      | 'graph_node_unsupported',
    message: string
  ) {
    super(message);
    this.name = 'GraphEvaluationError';
  }
}

export interface GraphEvaluationLimits {
  readonly maxDepth: number;
  readonly maxWork: number;
  readonly maxBytes: number;
}
export const GRAPH_EVALUATION_LIMITS: GraphEvaluationLimits = {
  maxDepth: 64,
  maxWork: 100_000,
  maxBytes: 2 * 1024 * 1024
};

/** One budget across nested evaluation, referenced values and all node bindings. */
export class GraphEvaluationBudget {
  private work = 0;
  private bytes = 0;
  readonly limits: GraphEvaluationLimits;
  constructor(limits: Partial<GraphEvaluationLimits> = {}) {
    this.limits = { ...GRAPH_EVALUATION_LIMITS, ...limits };
    for (const [name, value] of Object.entries(this.limits))
      if (
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > GRAPH_EVALUATION_LIMITS[name as keyof GraphEvaluationLimits]
      )
        throw new GraphEvaluationError('graph_evaluation_budget', 'invalid graph evaluation limit');
  }
  visit(depth: number, bytes = 0): void {
    this.work++;
    this.bytes += bytes;
    if (
      depth > this.limits.maxDepth ||
      this.work > this.limits.maxWork ||
      this.bytes > this.limits.maxBytes
    )
      throw new GraphEvaluationError('graph_evaluation_budget', 'graph evaluation limit exceeded');
  }
}

export const graphNull = (): GraphValue => ({ kind: 'null' });
const invalid = (): never => {
  throw new GraphEvaluationError('graph_value_invalid', 'invalid graph value');
};
const numberPattern = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;
export function graphNumber(token: string): GraphValue {
  decimal(token);
  return { kind: 'number', value: token };
}

function decimal(token: string): { sign: number; digits: string; order: number } {
  if (typeof token !== 'string' || token.length > 1024) return invalid();
  const match = numberPattern.exec(token);
  if (!match) return invalid();
  const exponent = Number(match[4] ?? '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1_000_000) return invalid();
  const fraction = match[3] ?? '';
  const raw = `${match[2]}${fraction}`.replace(/^0+/, '');
  if (!raw) return { sign: 0, digits: '0', order: 0 };
  return {
    sign: match[1] ? -1 : 1,
    digits: raw.replace(/0+$/, ''),
    order: raw.length + exponent - fraction.length
  };
}

/** Digit/exponent comparison avoids both floating point and allocating 10^exponent. */
export function compareGraphNumbers(left: string, right: string): number {
  const a = decimal(left),
    b = decimal(right);
  if (a.sign !== b.sign) return Math.sign(a.sign - b.sign);
  if (a.sign === 0) return 0;
  if (a.order !== b.order) return a.sign * Math.sign(a.order - b.order);
  const length = Math.max(a.digits.length, b.digits.length);
  const x = a.digits.padEnd(length, '0'),
    y = b.digits.padEnd(length, '0');
  return a.sign * (x < y ? -1 : x > y ? 1 : 0);
}

export function graphNumberIsInteger(token: string): boolean {
  const value = decimal(token);
  return value.sign === 0 || value.order >= value.digits.length;
}

export function graphObject(entries: Iterable<readonly [string, GraphValue]>): GraphValue {
  const fields: Record<string, GraphValue> = Object.create(null) as Record<string, GraphValue>;
  for (const [name, value] of entries) {
    if (Object.hasOwn(fields, name))
      throw new GraphEvaluationError('graph_value_invalid', 'duplicate graph object field');
    Object.defineProperty(fields, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return { kind: 'object', fields };
}

/** Runtime requires Node 24's JSON reviver source. Reject if exact token access is absent. */
export function parseGraphValue(
  json: string,
  limits: Partial<GraphEvaluationLimits> = {}
): GraphValue {
  const budget = new GraphEvaluationBudget(limits);
  if (utf8ByteLength(json) > budget.limits.maxBytes)
    throw new GraphEvaluationError('graph_evaluation_budget', 'graph JSON exceeds byte limit');
  // Preflight nesting before JSON.parse builds the tree or runs recursive revivers.
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const character of json) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '[' || character === '{') budget.visit(++depth);
    else if (character === ']' || character === '}') depth--;
  }
  const parse = JSON.parse as (
    text: string,
    reviver: (key: string, value: unknown, context: { source?: string }) => unknown
  ) => unknown;
  try {
    return parse(json, (_key, value, context): GraphValue => {
      budget.visit(0);
      if (value === null) return graphNull();
      if (typeof value === 'number')
        return context?.source ? graphNumber(context.source) : invalid();
      if (typeof value === 'boolean' || typeof value === 'string')
        return { kind: typeof value, value } as GraphValue;
      if (Array.isArray(value)) return { kind: 'array', items: value as GraphValue[] };
      if (value && typeof value === 'object')
        return graphObject(Object.entries(value) as [string, GraphValue][]);
      return invalid();
    }) as GraphValue;
  } catch (error) {
    if (error instanceof GraphEvaluationError) throw error;
    return invalid();
  }
}

/** Read only own data properties, including on restored state; getters never execute. */
export function graphDataProperty(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return invalid();
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property || !('value' in property)) return invalid();
  return property.value;
}

function graphFieldNames(fields: unknown): string[] {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return invalid();
  const names: string[] = [];
  for (const name of Reflect.ownKeys(fields)) {
    if (typeof name !== 'string' || !Object.getOwnPropertyDescriptor(fields, name)?.enumerable)
      return invalid();
    names.push(name);
  }
  return names;
}

export function encodeGraphValue(
  value: GraphValue,
  limits: Partial<GraphEvaluationLimits> = {}
): string {
  const budget = new GraphEvaluationBudget(limits);
  const encode = (item: unknown, depth: number): string => {
    budget.visit(depth);
    const text = (value: string) => {
      budget.visit(depth, utf8ByteLength(value));
      return value;
    };
    const kind = graphDataProperty(item, 'kind');
    if (kind === 'null') return text('null');
    if (kind === 'boolean') {
      const value = graphDataProperty(item, 'value');
      if (typeof value !== 'boolean') return invalid();
      return text(value ? 'true' : 'false');
    }
    if (kind === 'string') {
      const value = graphDataProperty(item, 'value');
      if (typeof value !== 'string') return invalid();
      return text(JSON.stringify(value));
    }
    if (kind === 'number') {
      const token = graphDataProperty(item, 'value');
      if (typeof token !== 'string') return invalid();
      decimal(token);
      return text(token);
    }
    if (kind === 'array') {
      const items = graphDataProperty(item, 'items');
      if (!Array.isArray(items)) return invalid();
      if (items.length > budget.limits.maxWork)
        throw new GraphEvaluationError('graph_evaluation_budget', 'graph array exceeds work limit');
      return (
        text('[') +
        Array.from({ length: items.length }, (_, index) =>
          encode(graphDataProperty(items, String(index)), depth + 1)
        ).join(text(',')) +
        text(']')
      );
    }
    if (kind === 'object') {
      const fields = graphDataProperty(item, 'fields');
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return invalid();
      return (
        text('{') +
        graphFieldNames(fields)
          .sort()
          .map(
            (key) =>
              text(JSON.stringify(key) + ':') + encode(graphDataProperty(fields, key), depth + 1)
          )
          .join(text(',')) +
        text('}')
      );
    }
    return invalid();
  };
  const json = encode(value, 0);
  if (utf8ByteLength(json) > budget.limits.maxBytes)
    throw new GraphEvaluationError('graph_evaluation_budget', 'graph JSON exceeds byte limit');
  return json;
}

/** Count every expanded occurrence, not just distinct object identities. */
export function chargeGraphValue(
  value: GraphValue,
  budget: GraphEvaluationBudget,
  depth = 0
): void {
  budget.visit(depth);
  switch (graphDataProperty(value, 'kind')) {
    case 'number': {
      const token = graphDataProperty(value, 'value');
      if (typeof token !== 'string') return invalid();
      decimal(token);
      budget.visit(depth, token.length);
      return;
    }
    case 'string': {
      const text = graphDataProperty(value, 'value');
      if (typeof text !== 'string') return invalid();
      budget.visit(depth, utf8ByteLength(JSON.stringify(text)));
      return;
    }
    case 'boolean':
      if (typeof graphDataProperty(value, 'value') !== 'boolean') return invalid();
      budget.visit(depth, 5);
      return;
    case 'null':
      budget.visit(depth, 4);
      return;
    case 'array': {
      const items = graphDataProperty(value, 'items');
      if (!Array.isArray(items)) return invalid();
      budget.visit(depth, items.length + 2);
      if (items.length > budget.limits.maxWork)
        throw new GraphEvaluationError('graph_evaluation_budget', 'graph array exceeds work limit');
      for (let index = 0; index < items.length; index++)
        chargeGraphValue(graphDataProperty(items, String(index)) as GraphValue, budget, depth + 1);
      return;
    }
    case 'object': {
      const fields = graphDataProperty(value, 'fields');
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return invalid();
      for (const key of graphFieldNames(fields)) {
        budget.visit(depth, utf8ByteLength(JSON.stringify(key)) + 2);
        chargeGraphValue(graphDataProperty(fields, key) as GraphValue, budget, depth + 1);
      }
      budget.visit(depth, 2);
      return;
    }
    default:
      return invalid();
  }
}

/** Keys, brackets and commas of a container evaluation built; its children were charged where produced. */
export function chargeGraphContainer(
  value: GraphValue,
  budget: GraphEvaluationBudget,
  depth = 0
): void {
  budget.visit(depth);
  const kind = graphDataProperty(value, 'kind');
  if (kind === 'array') {
    const items = graphDataProperty(value, 'items');
    if (!Array.isArray(items)) return invalid();
    budget.visit(depth, items.length + 2);
    return;
  }
  if (kind !== 'object') return invalid();
  const fields = graphDataProperty(value, 'fields');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return invalid();
  for (const key of graphFieldNames(fields))
    budget.visit(depth, utf8ByteLength(JSON.stringify(key)) + 2);
  budget.visit(depth, 2);
}

export function graphValuesEqual(
  left: GraphValue,
  right: GraphValue,
  budget = new GraphEvaluationBudget(),
  depth = 0
): boolean {
  if (depth === 0) {
    chargeGraphValue(left, budget);
    chargeGraphValue(right, budget);
  }
  budget.visit(depth);
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'null':
      return true;
    case 'number':
      return right.kind === 'number' && compareGraphNumbers(left.value, right.value) === 0;
    case 'boolean':
      return right.kind === 'boolean' && left.value === right.value;
    case 'string':
      return right.kind === 'string' && left.value === right.value;
    case 'array':
      return (
        right.kind === 'array' &&
        left.items.length === right.items.length &&
        left.items.every((value, index) =>
          graphValuesEqual(value, right.items[index]!, budget, depth + 1)
        )
      );
    case 'object':
      return (
        right.kind === 'object' &&
        Object.keys(left.fields).length === Object.keys(right.fields).length &&
        Object.entries(left.fields).every(
          ([key, value]) =>
            Object.hasOwn(right.fields, key) &&
            graphValuesEqual(value, right.fields[key]!, budget, depth + 1)
        )
      );
  }
}
