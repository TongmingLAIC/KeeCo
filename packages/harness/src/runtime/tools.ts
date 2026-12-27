import { PluginCapabilityMismatch, pluginContractOf } from '@keeco/contracts';
import { startHarnessTiming } from '../timings.js';
import { hasIntrinsicConstructor } from './values.js';
import { declaredTool } from './plugin-capabilities.js';
import { Validator, type Schema as InputJsonSchema } from '@cfworker/json-schema';
import { migrateToolDisplay } from '@keeco/contracts';
import {
  readBackSchema,
  sessionActivityActionSchema,
  type AssetLocalization,
  type PluginCapabilityPermission,
  type PluginCapabilityRequirement,
  type PluginRuntimeCapabilities,
  type SessionActivityAction,
  type ToolApprovalMode
} from '@keeco/contracts';
/**
 * Tool registry and execution pipeline (C07 native capability surface).
 *
 * Adopted from deepseek-harness `dsh-tools` (commit
 * 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see docs/runtime/upstream-lock.json
 * and docs/runtime/ADOPTION-MAP.md). KeeCo owns this implementation; the registry
 * semantics — scoped registrations shadowing globals, one visibility resolver
 * feeding presentation/lookup/dispatch, the pre/guard/around/post/result
 * pipeline, lossless materialization, and cancellation convergence — are
 * preserved exactly.
 *
 * Scoped reduction, recorded in ADOPTION-MAP: the upstream PTC presentation
 * mode (`run_code` transport, generated TS/Py SDK renderers, sandbox
 * escalation vocabulary, `ptcRuntime`/`sandboxPolicy` service lookups) is NOT
 * absorbed. No PTC backend exists in this workspace, and KeeCo's untrusted
 * execution goes through the execution-plane's isolated subprocess host — a
 * second in-registry code-execution transport would be unreachable machinery.
 * The `mode` config field keeps its parse shape but non-`native` values fail
 * loudly at construction; `presentAs` accepts only `native`. Nothing fakes a
 * PTC runtime (fail-closed, never fail-open).
 */

import { Context, Service, type Fiber } from '@keeco/cordis';
import z from '@keeco/schemastery';
import {
  AnonymousEntries,
  NamedEntries,
  ScopedLayers,
  type Scoped,
  type ScopeKey,
  scopeOf,
  scopeTarget
} from './scope.js';
import {
  HarnessError,
  type ContentBlock,
  type ToolCallId,
  type ToolSchema,
  type UserMessage
} from './types.js';
import {
  assertNever,
  deepFreeze,
  deepEqualJson,
  isJsonValue,
  snapshotJsonValue,
  type JsonObject,
  type JsonValue
} from './values.js';
import type { Agent } from './agent.js';
import type { ToolCallView, ToolResultView } from './presentation.js';

declare module '@keeco/cordis' {
  interface Context {
    tools: ToolRuntime;
    pluginCapabilities: {
      resolve(
        kind: PluginCapabilityRequirement['kind'],
        id: string
      ): Promise<PluginRuntimeCapabilities['providers'][number] | null>;
    };
    /** The single host-owned authorization and approval gate. */
    approval: ApprovalService;
  }
  interface Events {
    /**
     * Allow, deny, cancel, or ask before dispatch. `next()` delegates to allow;
     * `cancel` selects the canonical pre-dispatch cancellation result, and missing
     * approval support turns `ask` into denial. Async gates must observe
     * `exec.signal`; the registry rechecks cancellation after they settle but
     * never abandons their promise.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent's calls.
     * @param exec - the pending call (name, parsed arguments, caller agent).
     * @mode waterfall
     */
    'tools/pre-execute'(
      this: Scoped<ToolRuntime>,
      exec: ToolExecution,
      next: () => Promise<PreToolDecision>
    ): Promise<PreToolDecision>;
    /**
     * Around-dispatch waterfall for timeout, retry, or metrics. `next()` returns
     * a normalized result; wrappers may change only `exec.signal`, while call
     * identity remains immutable. The registry re-fuses the original caller
     * signal before the body, so replacement cannot detach caller cancellation;
     * wrappers must still restore their signal and reach quiescence.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent's calls.
     * @param exec - the allowed call about to dispatch (name, parsed arguments, caller agent, signal).
     * @mode waterfall
     */
    'tools/execute'(
      this: Scoped<ToolRuntime>,
      exec: ToolDispatchExecution,
      next: () => Promise<ToolExecutionResult>
    ): Promise<ToolExecutionResult>;
    /**
     * Accept, replace, enrich, or block a normalized dispatch result. `next()`
     * accepts it unchanged; thrown tools still reach this waterfall as errors. Async
     * listeners must observe `exec.signal`; after they settle, caller
     * cancellation replaces only a successful accepted outcome with the code
     * selected by whether the tool body was invoked.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent's calls.
     * @param exec - the call that just ran (name, parsed arguments, caller agent).
     * @param result - the dispatch outcome a listener may accept, replace, or block.
     * @mode waterfall
     */
    'tools/post-execute'(
      this: Scoped<ToolRuntime>,
      exec: ToolExecution,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>
    ): Promise<PostToolDecision>;
    /**
     * Observe the frozen, lossless-JSON final outcome. Listener failures are contained.
     * Scope-filtered dispatch: keyed by `exec.agent`.
     * @param exec - the execution object that traversed the pipeline.
     * @param result - a deep-frozen snapshot of the final returned result.
     * @mode emit
     */
    'tools/result'(
      this: Scoped<ToolRuntime>,
      exec: Readonly<ToolExecution>,
      result: Readonly<ToolExecutionResult>
    ): undefined;
    /**
     * Persist the finalized outcome before it can enter model history.
     * Unlike result observers, a failed commit aborts consumption. The runtime,
     * not a plugin, reports whether the around-dispatch boundary was entered.
     * @mode parallel
     */
    'tools/commit'(
      this: Scoped<ToolRuntime>,
      exec: Readonly<ToolExecution>,
      result: Readonly<ToolExecutionResult>,
      state: Readonly<{ dispatched: boolean }>
    ): Promise<void>;
    /**
     * A tool was registered or unregistered, or a scoped restriction changed
     * (the available tool set changed — possibly for one scope only). An
     * UNFILTERED registry-subject notification, deliberately not scope-filtered
     * dispatch: a global change concerns every agent's next assembly, so a
     * scoped listener subscribing here sees every change, not just its own
     * scope's.
     * @mode emit
     */
    'tools/change'(): void;
  }
}

// ---------------------------------------------------------------------------
// Enforced JSON Schema subset
// ---------------------------------------------------------------------------

/** Scalar JSON values supported by `enum` and `const`. */
export type JsonSchemaScalar = string | number | boolean | null;

/** Single-type keywords accepted by the enforced subset. */
export type JsonSchemaType =
  'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

/** The scalar subset of {@link JsonSchemaType} a scalar leaf may declare. */
export type JsonSchemaScalarType = Exclude<JsonSchemaType, 'object' | 'array'>;

/**
 * One raw JSON Schema node in the enforced subset. The optional fields express
 * the external wire schema; {@link assertSupportedJsonSchema} rejects invalid
 * combinations before a caller treats the node as trusted.
 */
export interface JsonSchemaNode {
  /** Omit with no constraints for any JSON value, or use `oneOf`. */
  type?: JsonSchemaType;
  /** Exactly one branch must validate; at least two branches are required. */
  oneOf?: JsonSchemaNode[];
  /** Nested property schemas (`type: 'object'` only). */
  properties?: Record<string, JsonSchemaNode>;
  /** Required property names; each must appear in `properties`. */
  required?: string[];
  /** `false` rejects undeclared keys; absent/`true` follows JSON Schema's open default. */
  additionalProperties?: boolean;
  /** Item schema (`type: 'array'` only); absent accepts any JSON item. */
  items?: JsonSchemaNode;
  /** Allowed values for a scalar node. */
  enum?: JsonSchemaScalar[];
  /** The single allowed value for a scalar node. */
  const?: JsonSchemaScalar;
  /** Annotation, ignored for validation. */
  description?: string;
  /** Annotation, ignored for validation. */
  title?: string;
  /** Annotation, ignored for validation but required to be lossless JSON. */
  default?: JsonValue;
  /** Annotation, ignored for validation but required to be lossless JSON. */
  examples?: JsonValue;
}

/** A consumer-constrained object-rooted schema. */
export type ObjectJsonSchema = JsonSchemaNode & {
  type: 'object';
};

/**
 * Thrown when a raw schema falls outside the enforced subset. `violations`
 * lists every offending path instead of stopping at the first author error.
 */
export class JsonSchemaError extends HarnessError {
  /** Individual schema violations in walk order. */
  readonly violations: string[];

  constructor(violations: string[]) {
    super(`unsupported JSON schema: ${violations.join('; ')}`, 'UNSUPPORTED_SCHEMA');
    this.name = 'JsonSchemaError';
    this.violations = violations;
  }
}

const CONSTRAINT_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const'
]);
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples']);
const SCHEMA_TYPES: readonly string[] = [
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null'
];

/** Whether a candidate is one realm's intrinsic `Object.prototype`. */
function isIntrinsicObjectPrototype(value: object): boolean {
  return Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object');
}

/**
 * Test for a realm-agnostic plain JSON record without accepting arrays or
 * exotic objects.
 * @param value - candidate record from any JavaScript realm.
 * @returns Whether the value has a plain-object prototype chain.
 */
export function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value) as unknown;
    return (
      prototype === null || (typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype))
    );
  } catch {
    return false;
  }
}

/** Whether an array uses one realm's intrinsic `Array.prototype`. */
function hasPlainArrayPrototype(value: readonly unknown[]): boolean {
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (!Array.isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false;
  const objectPrototype = Object.getPrototypeOf(prototype) as unknown;
  return (
    typeof objectPrototype === 'object' &&
    objectPrototype !== null &&
    isIntrinsicObjectPrototype(objectPrototype)
  );
}

/** Return whether a record contains only own enumerable string keys. */
function hasOnlyEnumerableStringKeys(value: object): boolean {
  try {
    return Reflect.ownKeys(value).every(
      (key) => typeof key === 'string' && Object.prototype.propertyIsEnumerable.call(value, key)
    );
  } catch {
    return false;
  }
}

/**
 * Test for an ordinary schema record whose keys survive JSON projection.
 * @param value - candidate record from any JavaScript realm.
 * @returns Whether the record has an intrinsic prototype and only own enumerable string keys.
 */
export function isJsonSchemaRecord(value: unknown): value is Record<string, unknown> {
  return isPlainJsonRecord(value) && hasOnlyEnumerableStringKeys(value);
}

/**
 * Test for a dense ordinary array with no JSON-invisible decorations.
 * @param value - candidate array from any JavaScript realm.
 * @returns Whether the array is intrinsic, dense, and undecorated.
 */
export function isPlainJsonArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  try {
    if (!hasPlainArrayPrototype(value) || Reflect.ownKeys(value).length !== value.length + 1)
      return false;
    for (let index = 0; index < value.length; index++)
      if (!Object.hasOwn(value, index)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Lossless finite JSON number, excluding negative zero. */
function isJsonNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0);
}

/** Whether a scalar is valid for one declared schema type. */
function scalarMatches(type: JsonSchemaScalarType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return isJsonNumber(value);
    case 'integer':
      return isJsonNumber(value) && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    /* v8 ignore next -- JsonSchemaScalarType is closed; this retains compile-time exhaustiveness. */
    default:
      return assertNever(type, 'JsonSchemaType');
  }
}

/** Keywords that are invalid beside `oneOf`. */
const ONE_OF_SIBLING_KEYWORDS = [
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const'
] as const;

/** Validate object-only fields after its property schemas have been visited. */
function checkObjectSchemaTail(
  node: Record<string, unknown>,
  path: string,
  properties: unknown,
  violations: string[]
): void {
  const hasRequired = Object.hasOwn(node, 'required');
  const required = hasRequired ? node.required : undefined;
  if (hasRequired) {
    if (!isPlainJsonArray(required) || required.some((entry) => typeof entry !== 'string'))
      violations.push(`${path}.required must be an array of strings`);
    else {
      const declared = isJsonSchemaRecord(properties) ? properties : {};
      for (const key of required as string[])
        if (!Object.hasOwn(declared, key))
          violations.push(`${path}.required names "${key}" which is not in properties`);
    }
  }
  if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean')
    violations.push(`${path}.additionalProperties must be a boolean`);
}

/** One deferred schema-walk task. */
type SchemaCheckTask =
  | { readonly kind: 'enter'; readonly node: unknown; readonly path: string }
  | { readonly kind: 'leave'; readonly node: unknown }
  | { readonly kind: 'one-of-tail'; readonly node: Record<string, unknown>; readonly path: string }
  | {
      readonly kind: 'object-tail';
      readonly node: Record<string, unknown>;
      readonly path: string;
      readonly properties: unknown;
    };

/** Collect every violation for one raw schema tree without using the JavaScript call stack. */
function checkSchemaNode(
  root: unknown,
  rootPath: string,
  violations: string[],
  seen: Set<unknown>
): void {
  const tasks: SchemaCheckTask[] = [{ kind: 'enter', node: root, path: rootPath }];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === 'leave') {
      seen.delete(task.node);
      continue;
    }
    if (task.kind === 'one-of-tail') {
      for (const key of ONE_OF_SIBLING_KEYWORDS)
        if (Object.hasOwn(task.node, key))
          violations.push(`${task.path}.${key} is not supported beside oneOf`);
      continue;
    }
    if (task.kind === 'object-tail') {
      checkObjectSchemaTail(task.node, task.path, task.properties, violations);
      continue;
    }
    const { node, path } = task;
    if (!isJsonSchemaRecord(node)) {
      violations.push(`${path} must be a schema object`);
      continue;
    }
    if (seen.has(node)) {
      violations.push(`${path} is circular`);
      continue;
    }
    seen.add(node);
    tasks.push({ kind: 'leave', node });
    for (const key of Object.keys(node)) {
      if (CONSTRAINT_KEYWORDS.has(key)) continue;
      if (ANNOTATION_KEYWORDS.has(key)) {
        try {
          if (!isJsonValue(node[key]))
            violations.push(`${path}.${key} annotation must be lossless JSON data`);
        } catch {
          violations.push(`${path}.${key} annotation must be lossless JSON data`);
        }
        continue;
      }
      violations.push(
        `${path}.${key} is not a supported keyword (subset: type/oneOf/properties/required/additionalProperties/items/enum/const + annotations)`
      );
    }
    if (Object.hasOwn(node, 'description') && typeof node.description !== 'string')
      violations.push(`${path}.description must be a string`);
    if (Object.hasOwn(node, 'title') && typeof node.title !== 'string')
      violations.push(`${path}.title must be a string`);
    const hasType = Object.hasOwn(node, 'type');
    const hasOneOf = Object.hasOwn(node, 'oneOf');
    if (hasType && hasOneOf) {
      violations.push(`${path} cannot declare both type and oneOf`);
      continue;
    }
    if (!hasType && !hasOneOf) {
      for (const key of ONE_OF_SIBLING_KEYWORDS)
        if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`);
      continue;
    }
    if (hasOneOf) {
      const oneOf = node.oneOf;
      tasks.push({ kind: 'one-of-tail', node, path });
      if (!isPlainJsonArray(oneOf) || oneOf.length < 2)
        violations.push(`${path}.oneOf must be an array of at least two schemas`);
      else
        for (let index = oneOf.length - 1; index >= 0; index--)
          tasks.push({ kind: 'enter', node: oneOf[index], path: `${path}.oneOf[${index}]` });
      continue;
    }
    const type = node.type;
    if (typeof type !== 'string' || !SCHEMA_TYPES.includes(type)) {
      violations.push(
        Array.isArray(type)
          ? `${path}.type must be a single type string (type arrays are not supported)`
          : `${path}.type must be one of ${SCHEMA_TYPES.join('/')}`
      );
      continue;
    }
    const schemaType = type as JsonSchemaType;
    const keywordTypes: Record<string, readonly JsonSchemaType[]> = {
      properties: ['object'],
      required: ['object'],
      additionalProperties: ['object'],
      items: ['array'],
      enum: ['string', 'number', 'integer', 'boolean', 'null'],
      const: ['string', 'number', 'integer', 'boolean', 'null']
    };
    for (const [key, types] of Object.entries(keywordTypes))
      if (Object.hasOwn(node, key) && !types.includes(schemaType))
        violations.push(`${path}.${key} is not supported on type "${schemaType}"`);
    switch (schemaType) {
      case 'object': {
        const properties = Object.hasOwn(node, 'properties') ? node.properties : undefined;
        tasks.push({ kind: 'object-tail', node, path, properties });
        if (Object.hasOwn(node, 'properties')) {
          if (!isJsonSchemaRecord(properties))
            violations.push(`${path}.properties must be an object of schemas`);
          else {
            const entries = Object.entries(properties);
            for (let index = entries.length - 1; index >= 0; index--) {
              const entry = entries[index];
              /* v8 ignore next -- the loop is bounded by the captured entry count. */
              if (entry === undefined) continue;
              tasks.push({ kind: 'enter', node: entry[1], path: `${path}.properties.${entry[0]}` });
            }
          }
        }
        break;
      }
      case 'array':
        if (Object.hasOwn(node, 'items'))
          tasks.push({ kind: 'enter', node: node.items, path: `${path}.items` });
        break;
      case 'string':
      case 'number':
      case 'integer':
      case 'boolean':
      case 'null': {
        const hasEnum = Object.hasOwn(node, 'enum');
        const allowed = hasEnum ? node.enum : undefined;
        const enumValid =
          isPlainJsonArray(allowed) &&
          (allowed as unknown[]).length > 0 &&
          (allowed as unknown[]).every((entry) => scalarMatches(schemaType, entry));
        if (hasEnum && !enumValid)
          violations.push(`${path}.enum must be a non-empty array of ${schemaType} values`);
        const hasConst = Object.hasOwn(node, 'const');
        const declaredConst = hasConst ? node.const : undefined;
        const constValid = scalarMatches(schemaType, declaredConst);
        if (hasConst) {
          if (!constValid) violations.push(`${path}.const must be a ${schemaType} value`);
          else if (enumValid && !(allowed as unknown[]).includes(declaredConst))
            violations.push(`${path}.const must be one of ${path}.enum when both are declared`);
        }
        break;
      }
      /* v8 ignore next -- schemaType was narrowed from the closed SCHEMA_TYPES table above. */
      default:
        assertNever(schemaType, 'JsonSchemaType');
    }
  }
}

/**
 * Assert that an arbitrary raw schema uses only the enforced subset.
 * Annotation-only schemas are accepted as the standard unconstrained-JSON
 * form; callers that require an object root use {@link assertObjectJsonSchema}.
 * @param schema - untrusted raw JSON Schema.
 * @returns Assertion that the schema belongs to the supported subset.
 */
export function assertSupportedJsonSchema(schema: unknown): asserts schema is JsonSchemaNode {
  const violations: string[] = [];
  checkSchemaNode(schema, 'schema', violations, new Set());
  if (violations.length > 0) throw new JsonSchemaError(violations);
}

/**
 * Assert the enforced subset plus the object-root constraint retained by
 * subagent and workflow structured outputs.
 * @param schema - untrusted caller-supplied schema.
 * @returns Assertion that the schema belongs to the supported subset and has an object root.
 */
export function assertObjectJsonSchema(schema: unknown): asserts schema is ObjectJsonSchema {
  const violations: string[] = [];
  checkSchemaNode(schema, 'schema', violations, new Set());
  if (
    violations.length === 0 &&
    (!isJsonSchemaRecord(schema) || !Object.hasOwn(schema, 'type') || schema.type !== 'object')
  )
    violations.push('schema.type must be "object" (structured output is object-rooted)');
  if (violations.length > 0) throw new JsonSchemaError(violations);
}

/** Safely test the lossless JSON boundary when a getter may throw. */
function safelyIsJsonValue(value: unknown): boolean {
  try {
    return isJsonValue(value);
  } catch {
    return false;
  }
}

/** Root-aware diagnostic path for the parameter validator's empty sentinel. */
function diagnosticPath(path: string): string {
  return path === '' ? 'arguments' : path;
}

/** Append one object property without a leading dot at an implicit root. */
function propertyPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

/** The generic exception-containment diagnostic owned by one valid schema node. */
function losslessValueViolation(path: string): string[] {
  return [`"${diagnosticPath(path)}" must be a lossless JSON value`];
}

/** Append diagnostics without spreading a potentially wide child result as call arguments. */
function appendViolations(target: string[], source: readonly string[]): void {
  for (const violation of source) target.push(violation);
}

/** One explicit-frame validation state for a schema/value pair. */
interface ValueFrame {
  node: Record<string, unknown>;
  value: unknown;
  path: string;
  catches: boolean;
  kind?: 'object' | 'array' | 'oneOf';
  phase: 'start' | 'children';
  children: { node: Record<string, unknown>; value: unknown; path: string }[];
  childIndex: number;
  violations: string[];
  tailViolations: string[];
  matches: number;
}

/** Initialize one validation frame with empty aggregation state. */
function valueFrame(node: Record<string, unknown>, value: unknown, path: string): ValueFrame {
  return {
    node,
    value,
    path,
    catches: false,
    phase: 'start',
    children: [],
    childIndex: 0,
    violations: [],
    tailViolations: [],
    matches: 0
  };
}

/** Validate one scalar node after its primitive type check. */
function checkScalarValue(node: Record<string, unknown>, value: unknown, path: string): string[] {
  const allowed = Object.hasOwn(node, 'enum') ? node.enum : undefined;
  if (allowed !== undefined && !(allowed as unknown[]).includes(value))
    return [`"${diagnosticPath(path)}" must be one of ${JSON.stringify(allowed)}`];
  if (Object.hasOwn(node, 'const') && value !== node.const)
    return [`"${diagnosticPath(path)}" must be ${JSON.stringify(node.const)}`];
  return [];
}

/** Validate one trusted schema/value pair with explicit frames rather than recursive calls. */
function checkValue(schema: Record<string, unknown>, value: unknown, path: string): string[] {
  const frames: ValueFrame[] = [valueFrame(schema, value, path)];
  let rootResult: string[] | undefined;
  const receive = (result: string[]): void => {
    const parent = frames.at(-1);
    if (parent === undefined) {
      rootResult = result;
      return;
    }
    if (parent.kind === 'oneOf') {
      if (result.length === 0) parent.matches++;
    } else appendViolations(parent.violations, result);
  };
  const finish = (result: string[]): void => {
    frames.pop();
    receive(result);
  };
  while (frames.length > 0) {
    const frame = frames.at(-1);
    /* v8 ignore next -- the loop condition guarantees a current frame. */
    if (frame === undefined) break;
    try {
      if (frame.phase === 'children') {
        if (frame.childIndex < frame.children.length) {
          const child = frame.children[frame.childIndex];
          /* v8 ignore next -- childIndex is bounded by children.length. */
          if (child === undefined) throw new Error('missing schema-value child frame');
          frame.childIndex++;
          frames.push(valueFrame(child.node, child.value, child.path));
          continue;
        }
        if (frame.kind === 'oneOf') {
          finish(
            frame.matches === 1
              ? []
              : [
                  `"${diagnosticPath(frame.path)}" must match exactly one oneOf branch (matched ${frame.matches})`
                ]
          );
          continue;
        }
        appendViolations(frame.violations, frame.tailViolations);
        if (frame.violations.length > 0) finish(frame.violations);
        else if (frame.kind === 'object')
          finish(
            safelyIsJsonValue(frame.value)
              ? []
              : [`"${diagnosticPath(frame.path)}" must be a lossless JSON object`]
          );
        else
          finish(
            safelyIsJsonValue(frame.value)
              ? []
              : [`"${diagnosticPath(frame.path)}" must be a dense lossless JSON array`]
          );
        continue;
      }
      const nodeType = Object.hasOwn(frame.node, 'type') ? frame.node.type : undefined;
      frame.catches = !(nodeType !== undefined && !SCHEMA_TYPES.includes(nodeType as string));
      const oneOf = Object.hasOwn(frame.node, 'oneOf') ? frame.node.oneOf : undefined;
      if (oneOf !== undefined) {
        frame.kind = 'oneOf';
        frame.children = Array.from(oneOf as unknown[], (branch) => ({
          node: branch as Record<string, unknown>,
          value: frame.value,
          path: frame.path
        }));
        frame.childIndex = 0;
        frame.matches = 0;
        frame.phase = 'children';
        continue;
      }
      if (nodeType === undefined) {
        finish(safelyIsJsonValue(frame.value) ? [] : losslessValueViolation(frame.path));
        continue;
      }
      switch (nodeType) {
        case 'object': {
          if (!isPlainJsonRecord(frame.value)) {
            finish([`"${diagnosticPath(frame.path)}" must be an object`]);
            break;
          }
          const properties = Object.hasOwn(frame.node, 'properties')
            ? (frame.node.properties ?? {})
            : {};
          const violations: string[] = [];
          const required = Object.hasOwn(frame.node, 'required') ? (frame.node.required ?? []) : [];
          for (const key of required as string[])
            if (
              !Object.hasOwn(frame.value as object, key) ||
              (frame.value as Record<string, unknown>)[key] === undefined
            )
              violations.push(`missing required property "${propertyPath(frame.path, key)}"`);
          const children: { node: Record<string, unknown>; value: unknown; path: string }[] = [];
          for (const [key, child] of Object.entries(properties as Record<string, unknown>)) {
            if (
              !Object.hasOwn(frame.value as object, key) ||
              (frame.value as Record<string, unknown>)[key] === undefined
            )
              continue;
            children.push({
              node: child as Record<string, unknown>,
              value: (frame.value as Record<string, unknown>)[key],
              path: propertyPath(frame.path, key)
            });
          }
          const tailViolations: string[] = [];
          if (
            Object.hasOwn(frame.node, 'additionalProperties') &&
            frame.node.additionalProperties === false
          ) {
            for (const key of Object.keys(frame.value as object))
              if (!Object.hasOwn(properties as object, key))
                tailViolations.push(
                  `"${propertyPath(frame.path, key)}" is not a declared property (additionalProperties: false)`
                );
          }
          frame.kind = 'object';
          frame.children = children;
          frame.childIndex = 0;
          frame.violations = violations;
          frame.tailViolations = tailViolations;
          frame.phase = 'children';
          break;
        }
        case 'array': {
          if (!Array.isArray(frame.value)) {
            finish([`"${diagnosticPath(frame.path)}" must be an array`]);
            break;
          }
          const items = Object.hasOwn(frame.node, 'items') ? frame.node.items : undefined;
          const children =
            items === undefined
              ? []
              : frame.value.flatMap((entry, index) => [
                  {
                    node: items as Record<string, unknown>,
                    value: entry,
                    path: `${frame.path}[${index}]`
                  }
                ]);
          frame.kind = 'array';
          frame.children = children;
          frame.childIndex = 0;
          frame.violations = [];
          frame.phase = 'children';
          break;
        }
        case 'string':
          finish(
            typeof frame.value === 'string'
              ? checkScalarValue(frame.node, frame.value, frame.path)
              : [`"${diagnosticPath(frame.path)}" must be a string`]
          );
          break;
        case 'number':
          finish(
            typeof frame.value !== 'number'
              ? [`"${diagnosticPath(frame.path)}" must be a number`]
              : !isJsonNumber(frame.value)
                ? [`"${diagnosticPath(frame.path)}" must be a finite JSON number`]
                : checkScalarValue(frame.node, frame.value, frame.path)
          );
          break;
        case 'integer':
          finish(
            !isJsonNumber(frame.value) || !Number.isInteger(frame.value)
              ? [`"${diagnosticPath(frame.path)}" must be an integer`]
              : checkScalarValue(frame.node, frame.value, frame.path)
          );
          break;
        case 'boolean':
          finish(
            typeof frame.value === 'boolean'
              ? checkScalarValue(frame.node, frame.value, frame.path)
              : [`"${diagnosticPath(frame.path)}" must be a boolean`]
          );
          break;
        case 'null':
          finish(
            frame.value === null
              ? checkScalarValue(frame.node, frame.value, frame.path)
              : [`"${diagnosticPath(frame.path)}" must be null`]
          );
          break;
        default:
          finish([assertNever(nodeType as never, 'JsonSchemaType')]);
      }
    } catch (error) {
      let failed = frames.pop();
      while (failed !== undefined && !failed.catches) failed = frames.pop();
      if (failed === undefined) throw error;
      receive(losslessValueViolation(failed.path));
    }
  }
  /* v8 ignore next -- every root frame finishes or throws. */
  return rootResult ?? losslessValueViolation(path);
}

/**
 * Validate a candidate value against an asserted raw schema. The function is
 * total for arbitrary values and returns path-qualified violations.
 * @param schema - a schema accepted by {@link assertSupportedJsonSchema}.
 * @param value - the candidate JSON value.
 * @param path - root label used in diagnostics.
 * @returns All violations in walk order; empty means valid.
 */
export function validateJsonSchemaValue(
  schema: JsonSchemaNode,
  value: unknown,
  path = 'value'
): string[] {
  return checkValue(schema as unknown as Record<string, unknown>, value, path);
}

/**
 * Lossless coercion of model arguments against the schema that will validate
 * them. Stringified numbers, booleans, and JSON arrays or objects become the
 * declared type. A value that does not convert is left in place.
 */
export function coerceJsonSchemaValue(schema: JsonSchemaNode, value: unknown): unknown {
  return coerceSchemaNode(schema as unknown as Record<string, unknown>, value);
}

function coerceSchemaNode(node: Record<string, unknown>, value: unknown): unknown {
  const branches = node['oneOf'];
  if (Array.isArray(branches)) {
    for (const branch of branches) {
      if (!isPlainJsonRecord(branch)) continue;
      const coerced = coerceSchemaNode(branch, value);
      if (checkValue(branch, coerced, '').length === 0) return coerced;
    }
    return value;
  }
  const expected = node['type'];
  if (expected === 'object' && typeof value === 'string') {
    const parsed = parseSchemaContainer(value, 'object');
    if (parsed !== undefined) value = parsed;
  }
  if (expected === 'array') {
    if (typeof value === 'string') {
      const parsed = parseSchemaContainer(value, 'array');
      if (parsed !== undefined) value = parsed;
    } else if (value !== null && value !== undefined && !Array.isArray(value)) {
      value = [value];
    }
  }
  if (typeof value === 'string' && (expected === 'integer' || expected === 'number')) {
    const number = coerceSchemaNumber(value, expected === 'integer');
    if (number !== undefined) return number;
  }
  if (typeof value === 'string' && expected === 'boolean') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  if (expected === 'null' && typeof value === 'string' && value.trim().toLowerCase() === 'null')
    return null;
  if (expected === 'object' && isPlainJsonRecord(value)) {
    const properties = node['properties'];
    if (!isPlainJsonRecord(properties)) return value;
    let changed = false;
    const next: Record<string, unknown> = { ...value };
    for (const [key, child] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key) || value[key] === undefined || !isPlainJsonRecord(child))
        continue;
      const coerced = coerceSchemaNode(child, value[key]);
      if (coerced !== value[key]) {
        next[key] = coerced;
        changed = true;
      }
    }
    return changed ? next : value;
  }
  if (expected === 'array' && Array.isArray(value) && isPlainJsonRecord(node['items'])) {
    let changed = false;
    const next = value.map((entry) => {
      const coerced = coerceSchemaNode(node['items'] as Record<string, unknown>, entry);
      if (coerced !== entry) changed = true;
      return coerced;
    });
    return changed ? next : value;
  }
  return value;
}

function coerceSchemaNumber(value: string, integerOnly: boolean): number | undefined {
  const text = value.trim();
  if (integerOnly) {
    if (!/^-?(?:0|[1-9]\d*)$/.test(text)) return undefined;
    const number = Number(text);
    return Number.isSafeInteger(number) ? number : undefined;
  }
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

function parseSchemaContainer(value: string, kind: 'array' | 'object'): unknown {
  const text = value.trim();
  if (kind === 'array' ? !text.startsWith('[') : !text.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (kind === 'array' && Array.isArray(parsed)) return parsed;
    if (kind === 'object' && isPlainJsonRecord(parsed)) return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Author-facing value-schema DSL
// ---------------------------------------------------------------------------

const ANNOTATION_KEYS = ['description', 'title', 'default', 'examples'] as const;

/** Annotation keywords shared by every author-facing schema node. */
export interface ValueSchemaAnnotations {
  /** Human-readable description projected into JSON Schema and generated types. */
  description?: string;
  /** Human-readable title projected into JSON Schema. */
  title?: string;
  /** Non-validating default annotation; it must be lossless JSON data. */
  default?: JsonValue;
  /** Non-validating examples annotation; it must be lossless JSON data. */
  examples?: JsonValue;
}

/** String value schema with type-correct literal constraints. */
export interface StringValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'string';
  enum?: readonly string[];
  const?: string;
}

/** Finite JSON-number schema with type-correct literal constraints. */
export interface NumberValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'number';
  enum?: readonly number[];
  const?: number;
}

/** Integer schema with type-correct literal constraints. */
export interface IntegerValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'integer';
  enum?: readonly number[];
  const?: number;
}

/** Boolean value schema with type-correct literal constraints. */
export interface BooleanValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'boolean';
  enum?: readonly boolean[];
  const?: boolean;
}

/** Null value schema with type-correct literal constraints. */
export interface NullValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'null';
  enum?: readonly null[];
  const?: null;
}

/** Array value schema; omitted `items` accepts any lossless JSON item. */
export interface ArrayValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'array';
  items?: ValueSchemaSpec;
}

/**
 * Explicit object value schema. Openness is mandatory so a nested or output
 * object never acquires an accidental JSON Schema default.
 */
export interface ObjectValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'object';
  properties?: ParameterSchemaSpec;
  additionalProperties: boolean;
}

/** Author-only unconstrained lossless JSON node. */
export interface JsonValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'json';
}

/** Exact-one union schema; at least two branches are required. */
export interface OneOfValueSchemaSpec extends ValueSchemaAnnotations {
  oneOf: readonly [ValueSchemaSpec, ValueSchemaSpec, ...ValueSchemaSpec[]];
}

/** One author-facing schema for any lossless JSON value root. */
export type ValueSchemaSpec =
  | StringValueSchemaSpec
  | NumberValueSchemaSpec
  | IntegerValueSchemaSpec
  | BooleanValueSchemaSpec
  | NullValueSchemaSpec
  | ArrayValueSchemaSpec
  | ObjectValueSchemaSpec
  | JsonValueSchemaSpec
  | OneOfValueSchemaSpec;

/** One implicit parameter-root property, optionally required. */
export type ParameterPropertySpec = ValueSchemaSpec & {
  required?: true;
};

/**
 * Tool parameter schema. The map itself is an implicit open object root;
 * requiredness remains a per-property `required: true` annotation.
 */
export type ParameterSchemaSpec = {
  [key: string]: ParameterPropertySpec;
  [key: symbol]: never;
};

/** Raw JSON Schema projection of the implicit parameter object. */
export interface ParameterJsonSchema extends ObjectJsonSchema {
  properties: Record<string, JsonSchemaNode>;
}

/** Throw one author-schema violation through the shared schema error type. */
function authorError(message: string): never {
  throw new JsonSchemaError([message]);
}

/** Copy own annotation fields for validation by the raw-schema boundary. */
function copyAnnotations(source: Record<string, unknown>, target: Record<string, unknown>): void {
  if (Object.hasOwn(source, 'description')) target.description = source.description;
  if (Object.hasOwn(source, 'title')) target.title = source.title;
  if (Object.hasOwn(source, 'default')) target.default = source.default;
  if (Object.hasOwn(source, 'examples')) target.examples = source.examples;
}

/** Reject author-only keys outside one node's declared vocabulary. */
function assertAuthorKeys(
  source: Record<string, unknown>,
  path: string,
  allowed: readonly string[]
): void {
  for (const key of Object.keys(source))
    if (!allowed.includes(key))
      authorError(`${path}.${key} is not supported by the value schema DSL`);
}

/** One compiled-node installation destination. */
type CompileDestination =
  | { readonly kind: 'root'; readonly holder: { value?: unknown } }
  | { readonly kind: 'property'; readonly target: Record<string, unknown>; readonly key: string }
  | { readonly kind: 'item'; readonly target: Record<string, unknown> }
  | { readonly kind: 'one-of'; readonly target: unknown[]; readonly index: number }
  | { readonly kind: 'object'; readonly target: Record<string, unknown> };

/** Install a compiled node without giving `__proto__` assignment semantics. */
function assignCompiledNode(destination: CompileDestination, node: unknown): void {
  switch (destination.kind) {
    case 'root':
      destination.holder.value = node;
      break;
    case 'property':
      Object.defineProperty(destination.target, destination.key, {
        value: node,
        enumerable: true,
        configurable: true,
        writable: true
      });
      break;
    case 'item':
      destination.target.items = node;
      break;
    case 'one-of':
      destination.target[destination.index] = node;
      break;
    case 'object':
      break;
  }
}

/** Install a compiled property map at its root or containing object node. */
function assignCompiledPropertyMap(
  destination: CompileDestination,
  compiled: { properties: unknown }
): void {
  if (destination.kind === 'root') destination.holder.value = compiled;
  else if (destination.kind === 'object') destination.target.properties = compiled.properties;
}

/** One deferred schema-compilation task. */
type CompileTask =
  | {
      readonly kind: 'value';
      readonly input: unknown;
      readonly path: string;
      readonly allowRequired: boolean;
      readonly destination: CompileDestination;
    }
  | {
      readonly kind: 'property-map';
      readonly input: unknown;
      readonly path: string;
      readonly destination: CompileDestination;
    }
  | {
      readonly kind: 'property';
      readonly property: unknown;
      readonly path: string;
      readonly key: string;
      readonly properties: Record<string, unknown>;
      readonly required: string[];
    }
  | {
      readonly kind: 'property-map-tail';
      readonly compiled: { properties: unknown; required?: string[] };
      readonly required: string[];
      readonly destination: CompileDestination;
    }
  | { readonly kind: 'leave'; readonly input: unknown };

/** Execute an author-schema compilation task graph without recursive descent. */
function runSchemaCompiler(initial: CompileTask): void {
  const seen = new Set<unknown>();
  const tasks: CompileTask[] = [initial];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === 'leave') {
      seen.delete(task.input);
      continue;
    }
    if (task.kind === 'property-map-tail') {
      if (task.required.length > 0) {
        task.compiled.required = task.required;
        if (task.destination.kind === 'object') task.destination.target.required = task.required;
      }
      continue;
    }
    if (task.kind === 'property') {
      if (!isJsonSchemaRecord(task.property))
        authorError(`${task.path} must be a value schema object`);
      if (Object.hasOwn(task.property, 'required') && task.property.required !== true)
        authorError(`${task.path}.required must be true when present`);
      if (Object.hasOwn(task.property, 'required') && task.property.required === true)
        task.required.push(task.key);
      tasks.push({
        kind: 'value',
        input: task.property,
        path: task.path,
        allowRequired: true,
        destination: { kind: 'property', target: task.properties, key: task.key }
      });
      continue;
    }
    if (task.kind === 'property-map') {
      if (!isJsonSchemaRecord(task.input))
        authorError(`${task.path} must be an object of value schemas`);
      if (seen.has(task.input)) authorError(`${task.path} is circular`);
      seen.add(task.input);
      const compiled = { properties: {} };
      const required: string[] = [];
      assignCompiledPropertyMap(task.destination, compiled);
      tasks.push({ kind: 'leave', input: task.input });
      tasks.push({
        kind: 'property-map-tail',
        compiled,
        required,
        destination: task.destination
      });
      const entries = Object.entries(task.input);
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        /* v8 ignore next -- the loop is bounded by the captured entry count. */
        if (entry === undefined) continue;
        tasks.push({
          kind: 'property',
          property: entry[1],
          path: `${task.path}.${entry[0]}`,
          key: entry[0],
          properties: compiled.properties,
          required
        });
      }
      continue;
    }
    const { input, path } = task;
    if (!isJsonSchemaRecord(input)) authorError(`${path} must be a value schema object`);
    if (seen.has(input)) authorError(`${path} is circular`);
    seen.add(input);
    const authorKeys = [...ANNOTATION_KEYS, ...(task.allowRequired ? ['required'] : [])];
    const node: Record<string, unknown> = {};
    assignCompiledNode(task.destination, node);
    tasks.push({ kind: 'leave', input });
    if (Object.hasOwn(input, 'oneOf')) {
      assertAuthorKeys(input, path, [...authorKeys, 'oneOf', 'type']);
      if (Object.hasOwn(input, 'type')) authorError(`${path} cannot declare both type and oneOf`);
      if (!isPlainJsonArray(input.oneOf))
        authorError(`${path}.oneOf must be an array of at least two value schemas`);
      const branches: unknown[] = [];
      node.oneOf = branches;
      copyAnnotations(input, node);
      for (let index = input.oneOf.length - 1; index >= 0; index--)
        tasks.push({
          kind: 'value',
          input: input.oneOf[index],
          path: `${path}.oneOf[${index}]`,
          allowRequired: false,
          destination: { kind: 'one-of', target: branches, index }
        });
      continue;
    }
    const inputType = Object.hasOwn(input, 'type') ? input.type : undefined;
    switch (inputType) {
      case 'json':
        assertAuthorKeys(input, path, [...authorKeys, 'type']);
        copyAnnotations(input, node);
        break;
      case 'object':
        assertAuthorKeys(input, path, [
          ...authorKeys,
          'type',
          'properties',
          'additionalProperties'
        ]);
        if (
          !Object.hasOwn(input, 'additionalProperties') ||
          typeof input.additionalProperties !== 'boolean'
        )
          authorError(`${path}.additionalProperties must be explicitly true or false`);
        node.type = 'object';
        copyAnnotations(input, node);
        node.additionalProperties = input.additionalProperties;
        if (Object.hasOwn(input, 'properties'))
          tasks.push({
            kind: 'property-map',
            input: input.properties,
            path: `${path}.properties`,
            destination: { kind: 'object', target: node }
          });
        break;
      case 'array':
        assertAuthorKeys(input, path, [...authorKeys, 'type', 'items']);
        node.type = 'array';
        copyAnnotations(input, node);
        if (Object.hasOwn(input, 'items'))
          tasks.push({
            kind: 'value',
            input: input.items,
            path: `${path}.items`,
            allowRequired: false,
            destination: { kind: 'item', target: node }
          });
        break;
      case 'string':
      case 'number':
      case 'integer':
      case 'boolean':
      case 'null':
        assertAuthorKeys(input, path, [...authorKeys, 'type', 'enum', 'const']);
        node.type = inputType;
        copyAnnotations(input, node);
        if (Object.hasOwn(input, 'enum')) {
          if (!isPlainJsonArray(input.enum))
            authorError(`${path}.enum must be a non-empty array of scalar values`);
          node.enum = Array.from(input.enum as unknown[], (entry) => entry);
        }
        if (Object.hasOwn(input, 'const')) node.const = input.const;
        break;
      default:
        authorError(
          `${path}.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`
        );
    }
  }
}

/** Compile one implicit property map, collecting per-property requiredness. */
function compilePropertyMap(
  input: unknown,
  path: string
): { properties: Record<string, unknown>; required?: string[] } {
  const holder: { value?: unknown } = {};
  runSchemaCompiler({
    kind: 'property-map',
    input,
    path,
    destination: { kind: 'root', holder }
  });
  /* v8 ignore next -- the root task assigns before scheduling any descendants. */
  return (
    (holder.value as { properties: Record<string, unknown>; required?: string[] }) ??
    authorError(`${path} did not compile`)
  );
}

/** Compile one author node without applying any consumer root restriction. */
function compileValueSchema(input: unknown, path: string): unknown {
  const holder: { value?: unknown } = {};
  runSchemaCompiler({
    kind: 'value',
    input,
    path,
    allowRequired: false,
    destination: { kind: 'root', holder }
  });
  /* v8 ignore next -- the root task assigns before scheduling any descendants. */
  return holder.value ?? authorError(`${path} did not compile`);
}

/**
 * Compile one author-facing value schema to the enforced raw JSON Schema
 * subset. The author-only `json` node becomes an annotation-only schema.
 * @param spec - schema for any JSON-value root.
 * @returns The asserted raw schema projection.
 */
export function valueSchemaSpecToJsonSchema(spec: ValueSchemaSpec): JsonSchemaNode {
  const schema = compileValueSchema(spec, 'schema');
  assertSupportedJsonSchema(schema);
  return schema as JsonSchemaNode;
}

/**
 * Compile the implicit open parameter object into raw JSON Schema.
 * @param spec - per-property parameter definitions.
 * @returns An object-rooted raw schema with no implicit-root openness override.
 */
export function parameterSchemaSpecToJsonSchema(spec: ParameterSchemaSpec): ParameterJsonSchema {
  const compiled = compilePropertyMap(spec, 'parameters');
  const schema = {
    type: 'object' as const,
    properties: compiled.properties as Record<string, JsonSchemaNode>,
    ...(compiled.required === undefined ? {} : { required: compiled.required })
  };
  assertSupportedJsonSchema(schema);
  return schema;
}

/** Invalid model-generated arguments for a typed tool. */
export class ToolArgsError extends HarnessError {
  /** Individual violations in schema-walk order. */
  readonly violations: string[];

  constructor(violations: string[]) {
    super(
      `invalid arguments: ${violations.join('; ')}. Supply correct parameters before retrying.`,
      'INVALID_ARGS'
    );
    this.name = 'ToolArgsError';
    this.violations = violations;
  }
}

/**
 * Validate model-generated arguments against an implicit parameter schema.
 * @param spec - declared parameter schema.
 * @param args - candidate arguments, however malformed.
 * @returns Path-qualified violations; empty means valid.
 */
export function validateArgs(spec: ParameterSchemaSpec, args: unknown): string[] {
  return validateJsonSchemaValue(parameterSchemaSpecToJsonSchema(spec), args, '');
}

// ---------------------------------------------------------------------------
// Tool definition contracts
// ---------------------------------------------------------------------------

/** Tool-owned canonical output contract used after the body returns a JSON value. */
export interface ToolOutputDefinition {
  /** Raw supported JSON Schema enforced against every successful canonical value. */
  readonly schema: JsonSchemaNode;
  /** Pure projection from validated arguments and value to Native/model content. */
  render(args: unknown, value: JsonValue): ContentBlock[];
  /** Pure replayable presentation projection, computed only for top-level calls. */
  presentationMeta?(args: unknown, value: JsonValue): JsonValue;
  /** Opaque identity of a read, before formatting or adding call-specific locators. */
  observation?(args: unknown, value: JsonValue): string | undefined;
  /** Argument path to result path: what must match once the result reports a read-back.
   * `*` in both stands for every entry of a list, compared with the entry at the same place. */
  readonly verify?: Readonly<Record<string, string>>;
  /** Whether reading back this exact call proves all of it, so that a verified result may end the turn. */
  settles?(args: unknown, value: unknown): boolean;
}

/** Host-declared provider metadata. Descriptive only; dispatch still uses the
 * sealed execution pin and the resource owner's permission checks. */
export interface CapabilityProvider {
  readonly id: string;
  readonly name: string;
  readonly kind: 'builtin' | 'plugin';
}

interface RegisteredInput {
  readonly schema: Record<string, unknown>;
  readonly validator: Validator;
  readonly description: string;
}

/** A registered tool: its schema plus the execution function. */
export interface ToolDefinition extends ToolSchema {
  readonly businessOperation?: import('@keeco/contracts').BusinessOperationDeclaration;
  readonly operationEvidence?: (
    value: unknown
  ) => import('../sessions.js').OperationEvidence | undefined;
  /** Alternate input contract selected by the owning host, never by call arguments. */
  readonly scopedInput?: Pick<ToolSchema, 'parameters' | 'description'> & {
    readonly applies: (scope: ScopeKey) => boolean;
  };
  /** Scoped host presentation hint; never grants dispatch or enters model arguments. */
  readonly initiallyVisible?: true;
  readonly capabilityProvider?: CapabilityProvider;
  /** Host-owned catalogue visibility; never supplied by model arguments. */
  readonly catalogScope?: { readonly tenantId: string };
  /** Author-declared display facts; never used for dispatch or authorization. */
  readonly display?: AssetLocalization & {
    readonly provider: import('@keeco/contracts').AssetText;
    readonly operation: import('@keeco/contracts').AssetText;
    readonly summary?: import('@keeco/contracts').AssetText | undefined;
  };
  /** Trusted dispatch binding, never part of the model-facing schema. */
  readonly executionPin?: { readonly capability: string; readonly operation?: string };
  /** Presentation category. Never enters the model's schema or grants execution. */
  readonly activity?: SessionActivityAction;
  readonly sessionRole?: import('@keeco/contracts').SessionToolRole;
  /** Business dispatch retry semantics. Omission is conservatively external-unknown. */
  readonly sideEffect?: 'none' | 'idempotent' | 'external-unknown';
  /** Declared resource requirements. The host and resource owner still authorize each call. */
  readonly permissions?: readonly PluginCapabilityPermission[];
  /** Every effect a call can have outside the session workspace. `network` names the argument
   * that lists the hosts it asks to reach; the host blocks any other connection. */
  readonly effects?: { readonly network?: string };
  /** Owner attests that both preparation and the body are non-interactive reads. */
  readonly taskReadScope?: 'session-folder' | 'pinned-instructions';
  readonly streamingRead?: true;
  /** Mandatory canonical output declaration. */
  readonly output: ToolOutputDefinition;
  /**
   * Run one accepted call and return only its canonical lossless-JSON value.
   * Async work must observe or forward `exec.signal` and settle only after its
   * owned work reaches quiescence. The registry preserves caller cancellation
   * through around-dispatch signal replacement and does not abandon this
   * promise, but it cannot hard-kill same-process code.
   * @param args - losslessly snapshotted, frozen model arguments.
   * @param exec - execution identity, cancellation signal, and context deferral.
   * @returns the canonical value declared by `output.schema`.
   */
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
  /**
   * Turn a request into the exact call to authorize, confirm and run. It only
   * reads. Its result replaces the arguments before any policy sees the call,
   * and a thrown error refuses the call.
   */
  prepare?(args: unknown, exec: ToolRunContext): Promise<unknown>;
  /**
   * Install execution-prepared content before `tools/post-execute` policies.
   * The callback is captured when the call starts and runs once for a
   * normalized outcome entering post-execute. Policy replacements remain
   * authoritative; pipeline failures that bypass post-execute skip projection.
   * @param exec - immutable execution identity and arguments.
   * @param result - normalized result before post-execute policy.
   * @returns replacement content, or undefined to preserve the renderer output.
   */
  projectContent?(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>
  ): ContentBlock[] | undefined;
  /**
   * Synchronous last-mile transform for model-facing content. The registry
   * snapshots this callback when execution starts and invokes it exactly once
   * for every normalized outcome, including pipeline failures that bypass
   * `tools/post-execute`, immediately before lossless materialization.
   * Returning `undefined` preserves the content; every other result field
   * remains registry-owned. The callback must be total and must not throw.
   * @param exec - immutable execution identity and arguments.
   * @param result - complete normalized outcome before materialization.
   * @returns replacement content, or `undefined` to preserve it.
   */
  finalizeContent?(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>
  ): ContentBlock[] | undefined;
  /**
   * Cooperative tool-call timeout budget in milliseconds. Omit for no deadline.
   * Enforced by a `tools/execute` wrapper; it is NEVER sent to the model —
   * `schemas()` whitelists only name/description/parameters. Declaring it
   * asserts this tool forwards `exec.signal` to a cooperative implementation
   * that can reach quiescence when the signal aborts.
   */
  timeoutMs?: number;
  /**
   * Pure synchronous classifier for overlap with sibling tool calls. Only
   * `true` opts in; omission, exceptions, non-`true` returns, and invalid
   * `defineTool` arguments are exclusive. This metadata is never model-visible.
   *
   * Opted-in executions must not mutate parent-owned state. Shared state must
   * tolerate concurrent dispatch; recorder races are permitted only when they
   * commute or fail closed.
   * @param args - parsed arguments; `defineTool` validates before calling.
   * @returns Whether this call may join a parallel group.
   */
  isConcurrencySafe?(args: unknown): boolean;
  /**
   * Optional: how to present the PENDING state of one call in a UI, derived from
   * the call's `args` (parsed arguments, `unknown` — the tool validates/narrows
   * its own input). Returns a {@link ToolCallView} (a `card`-tagged render intent),
   * or `undefined` (or omit the method) to fall back to a generic presentation
   * (title = tool name, raw args as input). Pure and side-effect-free: a UI may
   * call it during live streaming AND a session-log replay, so it must depend
   * only on `args`.
   */
  presentCall?(args: unknown): ToolCallView | undefined;
  /**
   * Optional: how to present the COMPLETED state, given the same `args` and the
   * durable result projection (`content`, failure state, and optional `meta`). Returns a
   * {@link ToolResultView}, or `undefined` (or omit the method) to keep the
   * pending title and render the raw result content. Pure and side-effect-free
   * for the same replay reason.
   */
  presentResult?(args: unknown, result: ToolResult): ToolResultView | undefined;
}

/** The completed outcome handed to {@link ToolDefinition.presentResult}. */
export interface ToolResult {
  /** The final model-facing content (or the rendered error text on failure). */
  content: ContentBlock[];
  /** Whether the call failed. */
  isError: boolean;
  /**
   * The tool-private presentation payload projected by its output declaration.
   * It is persisted verbatim on `tool/result` for Host presenters and Client
   * renderers to narrow independently. Absent when the tool declared no
   * projector or the call was nested under a composite transport.
   */
  meta?: JsonValue;
}

declare const toolExecutionTokenBrand: unique symbol;

/** Opaque call identity that permits correlation without exposing mutable execution state. */
export type ToolExecutionToken = symbol & {
  readonly [toolExecutionTokenBrand]: true;
};

/**
 * Caller-supplied description of one tool call. {@link ToolRuntime.execute}
 * adds the registry-owned token to form a pipeline {@link ToolExecution};
 * callers do not choose that token.
 */
export interface ToolExecutionInput {
  readonly callId: ToolCallId;
  /** Host-supplied business identity; never populated from tool arguments. */
  readonly authority?: Readonly<Record<string, string>>;
  /**
   * Root model-requested call owning this execution tree. Callers omit it for
   * a root execution; nested dispatchers propagate the enclosing value.
   */
  readonly rootCallId?: ToolCallId;
  readonly name: string;
  /** Losslessly JSON-serializable parsed arguments (tools validate their own schema). */
  readonly arguments: unknown;
  /** The agent on whose behalf the call runs (set by the agent loop). */
  readonly agent?: Agent;
  /**
   * Opaque token of the enclosing transport execution, when one exists. A
   * composite dispatcher sets this on sub-dispatches so commit-style observers
   * can wait for the outer outcome without receiving its live mutable
   * execution. The token also marks the call as a transport sub-dispatch
   * rather than a model-direct call. See {@link ToolRuntime.execute}.
   */
  readonly parent?: ToolExecutionToken;
  /** Nobody is asked about this call: one that needs a person's answer is refused. */
  readonly unattended?: true;
  /** Required caller-owned cancellation for this invocation. */
  readonly signal: AbortSignal;
}

/**
 * Scheduling mode for one pending call. `parallel` may overlap with siblings;
 * `exclusive` runs alone and forms an ordering barrier.
 */
export type ToolExecutionMode =
  | {
      kind: 'parallel';
    }
  | {
      kind: 'exclusive';
    };

/**
 * One pending tool call inside the registry pipeline. Parsed arguments cross
 * one lossless-JSON materialization boundary before policy and are deep-frozen;
 * call identity, the caller signal, and the registry-assigned {@link token} are
 * readonly. The registry freezes the complete object before `tools/result`
 * observers run.
 */
export interface ToolExecution extends ToolExecutionInput {
  /** Root model-requested call, resolved for every root and nested execution. */
  readonly rootCallId: ToolCallId;
  /** Registry-assigned identity shared with nested calls only as their opaque `parent` token. */
  readonly token: ToolExecutionToken;
}

/**
 * Around-dispatch view of a {@link ToolExecution}. A `tools/execute` wrapper
 * may replace the signal for its delegated lifetime, but it cannot remove it.
 * The registry fuses every replacement with the captured caller signal.
 */
export interface ToolDispatchExecution extends Omit<ToolExecution, 'signal'> {
  /** Cancellation signal visible to the next wrapper or tool body. */
  signal: AbortSignal;
}

/**
 * Runtime context handed to a tool implementation after the registry has
 * accepted a {@link ToolExecution}. {@link deferContext} attaches context to
 * this execution's own result — a composite tool ferries nested-dispatch
 * context back to the outer result, and a leaf tool may mint a fresh
 * plugin-sourced instruction; the loop appends it only after the
 * `tool/result`.
 */
export interface ToolRunContext extends ToolExecution {
  readonly businessOperation?: import('../sessions.js').BusinessOperationRef;
  /** Perform only the operation and target approved for this permission index. */
  readonly requestResource?: (permissionIndex: number) => Promise<unknown>;
  /**
   * Defer one context — typically a nested-dispatch context ferried by a
   * composite tool, or a fresh plugin-sourced instruction — until this tool's
   * final result reaches the agent loop. Contexts retain their individual
   * source and metadata and are emitted in call order.
   */
  deferContext(context: UserMessage): void;
  /**
   * Mark a successful final result as terminal for the current agent turn.
   * The marker rides this execution's own result (`concludesTurn` exists only
   * on {@link ToolExecutionSuccess}); a composite that dispatches nested
   * calls forwards it from the nested result, exactly like
   * `additionalContexts`, so only an authoritative nested success can
   * conclude the enclosing run.
   */
  concludeTurn(): void;
}

/**
 * Scheduler-only result after ordered pre-execute and guards. A `post-result`
 * still receives post-execute; a `final-result` bypasses it.
 * @internal
 */
export type ScheduledToolPreparation =
  | {
      kind: 'dispatch';
      exec: ToolRunContext;
    }
  | {
      kind: 'post-result';
      exec: ToolRunContext;
      result: ToolExecutionResult;
    }
  | {
      kind: 'final-result';
      exec: ToolRunContext;
      result: ToolExecutionResult;
    };

/**
 * Scheduler-only dispatch result. A `post-result` still receives post-execute;
 * a `final-result` already matches {@link ToolRuntime.execute} failure semantics.
 * @internal
 */
export type ScheduledToolDispatch =
  | {
      kind: 'post-result';
      result: ToolExecutionResult;
    }
  | {
      kind: 'final-result';
      result: ToolExecutionResult;
    };

/** Orders the questions that calls of one batch put to a person. @internal */
export interface ToolQuestionQueue {
  /** Resolves when this call may ask; true when another question was answered first. */
  next(): Promise<boolean>;
  /** Aborts open questions once the batch can no longer use their answers. */
  readonly withdrawn: AbortSignal;
}

/**
 * Symbol-keyed scheduler view that keeps pre/post policy ordered while
 * overlapping dispatch. Ordinary callers use {@link ToolRuntime.execute};
 * this is not a plugin extension point.
 * @internal
 */
export interface ToolRuntimeScheduler {
  /** Materialize input, run the ordered pre-execute/guard gate, and decide what stage follows. */
  prepare(
    exec: ToolExecutionInput,
    questions?: ToolQuestionQueue
  ): Promise<ScheduledToolPreparation>;
  /** Attempt an explicitly admitted read. A policy that requires interaction defers it to settlement. */
  streamRead(
    input: ToolExecutionInput,
    admitted: () => void,
    confirm: () => Promise<boolean>
  ): Promise<{ exec: ToolRunContext; result: ScheduledToolDispatch } | undefined>;
  /** Run only the around-dispatch/body stage. */
  dispatch(exec: ToolRunContext): Promise<ScheduledToolDispatch>;
  /** Run post-execute and definition-owned content finalization, then materialize and notify. */
  finalize(exec: ToolRunContext, result: ToolExecutionResult): Promise<ToolExecutionResult>;
  /** Run definition-owned content finalization, then materialize and notify without post-execute. */
  finish(exec: ToolRunContext, result: ToolExecutionResult): Promise<ToolExecutionResult>;
}

/**
 * Scheduler entry point omitted from the generated named service API.
 * @internal
 */
export const TOOL_RUNTIME_SCHEDULER: unique symbol = Symbol('keeco.tools.scheduler');

/** Canonical error code for cancellation after a tool body was invoked. */
export const TOOL_ABORTED = 'ABORTED';

/** Canonical error code for cancellation before a tool body was invoked. */
export const TOOL_ABORTED_BEFORE_DISPATCH = 'ABORTED_BEFORE_DISPATCH';

/** Structured error metadata for a failed tool call (alongside the model-facing text). */
export interface ToolErrorInfo {
  /** Optional opaque identity of the host policy boundary that refused this call. */
  denialBoundary?: string;
  name: string;
  code: string;
  /** Optional raw user-facing detail; durable projections preserve it but model-facing content does not include it. */
  reason?: string;
}

/** Canonical failure detail; internal routing information remains optional. */
export interface ToolFailure {
  /** Human-readable failure message without the Native `Error: ` envelope. */
  message: string;
  /** Internal error class/code used by policy and durable diagnostics. */
  info?: ToolErrorInfo;
}

// Only explicitly authored failures can supply content to the dispatch receipt.
const failureContent = new WeakMap<object, ContentBlock[]>();

export class ToolExecutionError extends HarnessError {
  constructor(message: string, code: string, content: ContentBlock[]) {
    super(message, code);
    if (content.some((block) => !['text', 'image', 'file'].includes(block.type)))
      throw new TypeError('invalid tool failure content');
    failureContent.set(this, materializePresentation(content) as unknown as ContentBlock[]);
  }
}

/**
 * Thrown (internally) when the model requests a tool that isn't registered.
 * Extends {@link HarnessError} (`code: 'UNKNOWN_TOOL'`) so an unknown-tool
 * failure is as routable as a tool-thrown one — retry/sandbox/replay code can
 * distinguish it from a tool body's own error.
 */
export class ToolNotFoundError extends HarnessError {
  /**
   * @param toolName - the name the caller asked for.
   * @param reachableFrom - how the model reaches this tool instead, when the
   *   name IS visible and only the presentation denies calling it directly.
   *   Omitted for a name that is registered nowhere.
   */
  constructor(toolName: string, reachableFrom?: string) {
    super(
      reachableFrom === undefined
        ? `unknown tool "${toolName}"`
        : `unknown tool "${toolName}": ${reachableFrom}`,
      'UNKNOWN_TOOL'
    );
    this.name = 'ToolNotFoundError';
  }
}

/** One malformed list can violate its schema once per row. */
function violationSummary(violations: readonly string[]): readonly string[] {
  return violations.length > 5
    ? [...violations.slice(0, 5), `${violations.length - 5} more`]
    : violations;
}

/** Thrown when a tool body or post-policy value violates its declared output. */
export class ToolOutputError extends HarnessError {
  /** Schema/value violations in validation order. */
  readonly violations: string[];

  constructor(toolName: string, violations: string[]) {
    super(
      `tool "${toolName}" returned invalid output: ${violationSummary(violations).join('; ')}`,
      'INVALID_TOOL_OUTPUT'
    );
    this.name = 'ToolOutputError';
    this.violations = violations;
  }
}

/** Successful canonical tool execution, including its Native/model projection. */
export interface ToolExecutionSuccess {
  readonly isError: false;
  /** Execution-local canonical value; deliberately omitted from durable events. */
  readonly value: JsonValue;
  readonly content: ContentBlock[];
  readonly error?: never;
  readonly meta?: JsonValue;
  readonly additionalContexts?: UserMessage[];
  /** The agent loop stops after committing this successful result batch. */
  readonly concludesTurn?: true;
  /**
   * What is known about the effect of an operation that ran. Every outcome is a
   * success so that nothing runs it again; only `verified` is evidence.
   */
  readonly verification?: ToolVerification;
  readonly observation?: string;
}

export type ToolVerification =
  | { readonly outcome: 'verified' }
  /** Reading the effect back showed something other than what was asked. */
  | { readonly outcome: 'incomplete'; readonly problems: readonly string[] }
  /** The result is malformed, or the effect could not be read back. */
  | { readonly outcome: 'unknown'; readonly problems: readonly string[] };

/** Failed canonical tool execution; failures never carry a successful value. */
export interface ToolExecutionFailure {
  readonly isError: true;
  readonly error: ToolFailure;
  readonly value?: never;
  readonly content: ContentBlock[];
  readonly meta?: JsonValue;
  readonly additionalContexts?: UserMessage[];
  readonly concludesTurn?: never;
  readonly verification?: never;
  readonly observation?: never;
}

/** The discriminated, execution-local outcome of one tool call. */
export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure;

/**
 * Arguments are already logged and presented when this decision is made.
 * An approval request keeps the audit reason separate from its localized prompt.
 */
export type PreToolDecision =
  | {
      kind: 'allow';
      approvalRevision?: number;
    }
  | {
      kind: 'deny';
      reason: string;
      info?: ToolErrorInfo;
    }
  | {
      kind: 'cancel';
      reason?: string;
    }
  | {
      kind: 'ask';
      operationRisk?: 'session-owned' | 'read' | 'create' | 'modify' | 'external' | 'unknown';
      delegationKey?: string;
      approvalReason?: 'delegation-required' | 'operation-confirmation' | 'mandatory-confirmation';
      /** Compatibility projection for consumers of the earlier approval contract. */
      requiresAuthorization?: boolean;
      /** Host policy version, never supplied by model arguments. */
      approvalRevision?: number;
      reason?: string;
      displayReason?: {
        readonly en: string;
        readonly [locale: string]: string;
      };
    };

/**
 * Post-dispatch decision: accept, replace one projection, attach context for the
 * next request, or block by turning corrective feedback into an error result.
 */
export type PostToolDecision =
  | {
      kind: 'accept';
      content?: ContentBlock[];
      value?: never;
      additionalContexts?: UserMessage[];
    }
  | {
      kind: 'accept';
      value: JsonValue;
      content?: never;
      additionalContexts?: UserMessage[];
    }
  | {
      kind: 'block';
      feedback: ContentBlock[];
      additionalContexts?: UserMessage[];
    };

/** How the registry presents its tools to the model (see {@link Config.mode}). */
export type ToolPresentationMode = 'native' | 'ptc' | 'both';

/** Plugin config: how the registered tools are presented to the model. */
export interface Config {
  /**
   * Model presentation. Only `native` (the default) is supported by the KeeCo
   * runtime: it sends every visible schema. The `ptc`/`both` presentation
   * transports of the upstream harness are not composed here (see the module
   * header), and configuring them fails at construction with an explicit
   * error rather than degrading silently.
   */
  mode?: ToolPresentationMode;
}

/**
 * Per-scope filter over global tools. Restrictions intersect and do not affect
 * scoped registrations.
 */
export interface ToolRestriction {
  /** Global tool names that stay visible; everything else is removed. */
  readonly allow?: readonly string[];
  /** Global tool names removed from visibility. */
  readonly deny?: readonly string[];
}

/**
 * A monotonic execution guard evaluated after every `tools/pre-execute`
 * listener and before the tool body. Returning a reason denies the call;
 * returning `undefined` leaves it unchanged. Because guards have no allow
 * result, listener ordering cannot turn a denial back into permission.
 * @param execution - the identity-protected call after extensible pre-execute policy completed.
 * @returns a final denial reason, or `undefined` to leave the call allowed.
 */
export type ToolGuard = (execution: Readonly<ToolExecution>) => string | undefined;

type ToolAvailabilityGuard = (
  call: Pick<ToolExecution, 'name' | 'signal' | 'parent' | 'unattended'>,
  definition: ToolDefinition | undefined
) => Promise<Extract<PreToolDecision, { kind: 'deny' }> | undefined>;

// ---------------------------------------------------------------------------
// Registry service
// ---------------------------------------------------------------------------

/** Convert one projector exception into the canonical invalid-output failure. */
function projectionError(toolName: string, projector: string, error: unknown): ToolOutputError {
  return new ToolOutputError(toolName, [`output.${projector} failed: ${errorMessage(error)}`]);
}

/** Snapshot one projector result before later durable-result materialization. */
function snapshotProjection(toolName: string, projector: string, candidate: unknown): JsonValue {
  try {
    const detached = snapshotJsonValue(candidate);
    if (detached === undefined)
      throw new ToolOutputError(toolName, [`output.${projector} returned non-lossless JSON`]);
    return detached;
  } catch (error) {
    if (error instanceof ToolOutputError) throw error;
    throw projectionError(toolName, projector, error);
  }
}

/** Snapshot one body or policy value into the canonical invalid-output failure class. */
function snapshotToolValue(toolName: string, candidate: unknown): JsonValue {
  try {
    const detached = snapshotJsonValue(candidate);
    if (detached === undefined) throw new ToolOutputError(toolName, ['value is not lossless JSON']);
    return detached;
  } catch (error) {
    if (error instanceof ToolOutputError) throw error;
    throw new ToolOutputError(toolName, [`value snapshot failed: ${errorMessage(error)}`]);
  }
}

/**
 * Best-effort human-readable message from an arbitrary thrown value: Error
 * instances use `.message`; non-Error objects with a string `message`
 * property (e.g. `throw { message: 'denied' }`) use it too, then an enclosed
 * `error` and a string `code`; everything else is stringified.
 */
function errorMessage(error: unknown, depth = 0): string {
  try {
    if (error instanceof Error) return error.message;
    if (
      typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof (error as { message: unknown }).message === 'string'
    )
      return (error as { message: string }).message;
    // A cancelled call rejects with its cancel cause, which has a kind and no message.
    if (typeof error === 'object' && error !== null && 'kind' in error)
      return `interrupted (${String((error as { kind: unknown }).kind)})`;
    if (typeof error === 'object' && error !== null) {
      const { error: inner, code } = error as { error?: unknown; code?: unknown };
      if (inner && depth < 3) return errorMessage(inner, depth + 1);
      if (typeof code === 'string') return code;
      return 'the operation failed without giving a reason';
    }
    return String(error);
  } catch {
    return '<unprintable thrown value>';
  }
}

/** Derive one failure message from policy feedback without changing its rendered blocks. */
function failureMessageFromContent(content: ContentBlock[]): string {
  const text = content
    .map((block) => (block.type === 'text' ? block.text : `[${block.type} content]`))
    .join('\n');
  return text.length > 0 ? text : 'tool result blocked by post-execute policy';
}

/** Snapshot and freeze one durable tool-result projection or reject lossy data. */
function materializePresentation(candidate: unknown): JsonValue {
  const detached = snapshotJsonValue(candidate);
  if (detached === undefined)
    throw new TypeError('tool result must be losslessly JSON-serializable');
  return deepFreeze(detached) as JsonValue;
}

/**
 * Project corrective instructions into model history. The original receipt,
 * public failure reason and dispatch outcome remain available independently.
 */
export function toolResultContext(result: ToolExecutionResult): ContentBlock[] {
  if (!result.isError) return result.content;
  const next = toolFailureGuidance(result.error.info);
  return next ? [...result.content, { type: 'text', text: next }] : result.content;
}

export function toolFailureGuidance(
  info?: Pick<ToolErrorInfo, 'name' | 'code'>
): string | undefined {
  if (info?.code === 'EXTERNAL_UNKNOWN')
    return 'Check the original operation status or receipt before attempting another write. If its effect cannot be confirmed, report the uncertainty.';
  if (info?.code === 'INVALID_ARGS')
    return 'Use the declared schema and the reported field violations to correct this call.';
  if (info?.code === 'APPLICATION_CALL_DECLARATION_REQUIRED')
    return 'The host could not authorize this call before execution. Changing search terms or requesting approval again cannot fix this check. Continue any independently authorized work. If blocked, tell the user which part of their request is still pending and give one available next step in their language. Do not imply the user denied access or the requested resource was missing.';
  if (info?.code === 'TOOL_APPROVAL_REJECTED')
    return 'Approval was declined. This request was not sent. Do not ask again, try another route, or suggest changing permissions.';
  if (info?.name === 'CapabilityPolicyError')
    return 'This route is unavailable under the current policy. Explain the blocker once if required for the task. A different tool under the same permission cannot resolve it.';
}

/** Structured `{ name, code }` for a thrown HarnessError, else undefined. */
function errorInfo(error: unknown): ToolErrorInfo | undefined {
  try {
    return error instanceof HarnessError
      ? {
          name: error.name,
          code: error.code
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/** One scope's complete tool-registry contribution. */
class ToolLayer {
  readonly tools: NamedEntries<ToolDefinition>;
  readonly restrictions = new AnonymousEntries<CompiledRestriction>();
  readonly guards = new AnonymousEntries<ToolGuard>();
  readonly availability = new AnonymousEntries<ToolAvailabilityGuard>();
  /**
   * Presentation this scope's agent declared for itself, shadowing the
   * deployment default. One cell rather than an entry table: two answers to
   * "which form does the model see" is a contradiction, not a merge.
   */
  mode?: ToolPresentationMode;

  constructor(scope: ScopeKey | undefined) {
    this.tools = new NamedEntries(
      (name) =>
        new Error(
          scope === undefined
            ? `tool "${name}" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`
            : `tool "${name}" is already registered in this scope`
        )
    );
  }

  /** Whether every contribution table in this aggregate layer is empty. */
  isEmpty(): boolean {
    return (
      this.tools.isEmpty() &&
      this.restrictions.isEmpty() &&
      this.guards.isEmpty() &&
      this.availability.isEmpty() &&
      this.mode === undefined
    );
  }

  /** Whether every compiled restriction in this layer admits a global tool name. */
  admits(name: string): boolean {
    for (const filter of this.restrictions.values())
      if (
        (filter.allow !== undefined && !filter.allow.has(name)) ||
        (filter.deny !== undefined && filter.deny.has(name))
      )
        return false;
    return true;
  }

  /** First monotonic denial from this layer's live guard registrations. */
  guardReason(exec: Readonly<ToolExecution>): string | undefined {
    for (const guard of this.guards.values()) {
      const reason = guard(exec);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }
}

/** One compiled {@link ToolRestriction} cell. */
interface CompiledRestriction {
  readonly allow?: Set<string>;
  readonly deny?: Set<string>;
}

/** One registry-resolved visibility view. */
interface ToolView {
  readonly visible: Map<string, ToolDefinition>;
  readonly knownNames: Set<string>;
  readonly restrictableNames: Set<string>;
}

/**
 * Tool registry and execution pipeline. Scoped registrations shadow globals.
 */
export class ToolRuntime extends Service {
  static inject = ['systemPrompt'];
  static Config = z.object({
    mode: z.union(['native', 'ptc', 'both']).default('native')
  });

  /** Internal staged view consumed by the agent loop's parallel scheduler. */
  readonly [TOOL_RUNTIME_SCHEDULER]: ToolRuntimeScheduler = {
    prepare: (exec, questions) => this.prepareScheduledExecution(exec, questions),
    streamRead: (input, admitted, confirm) => this.streamRead(input, admitted, confirm),
    dispatch: (exec) => this.dispatchScheduledExecution(exec),
    finalize: (exec, result) => this.finalizeScheduledExecution(exec, result),
    finish: (exec, result) => this.finishScheduledExecution(exec, result)
  };

  /** Context deferred by a running tool body, keyed by its scheduler-owned execution. */
  private readonly deferredContexts = new WeakMap<ToolRunContext, UserMessage[]>();
  /** Executions whose tool body declared the current turn complete. */
  private readonly concludingExecutions = new WeakSet<ToolRunContext>();
  private readonly requiresDispatchRecheck = new WeakSet<ToolRunContext>();
  private readonly explicitConfirmations = new WeakMap<ToolRunContext, string>();
  /** Calls still ahead of every policy, whose arguments may be prepared once. */
  private readonly unboundArguments = new WeakSet<Readonly<ToolExecution>>();
  private readonly requestedArguments = new WeakMap<ToolExecutionToken, unknown>();
  private readonly approvedOnce = new WeakMap<
    ToolRunContext,
    Extract<PreToolDecision, { kind: 'ask' }>
  >();
  private readonly dispatchedExecutions = new WeakSet<ToolRunContext>();
  private readonly streamingExecutions = new WeakMap<ToolExecutionToken, () => Promise<boolean>>();
  /** Original caller cancellation, kept outside the wrapper-mutable execution object. */
  private readonly cancellationStates = new WeakMap<
    ToolRunContext,
    { readonly callerSignal: AbortSignal; bodyInvoked: boolean }
  >();
  /** Definition-owned final content transform snapshotted before policy begins. */
  private readonly contentFinalizers = new WeakMap<ToolRunContext, Finalizer | undefined>();
  /** Execution-prepared content installed before post-execute policy. */
  private readonly contentProjectors = new WeakMap<ToolRunContext, Projector | undefined>();
  /**
   * The definition each in-flight execution froze at entry, keyed by
   * correlation token: every later resolution stage — body
   * dispatch, post-execute value replacement, around-dispatch normalization —
   * reads this snapshot instead of re-resolving by name, so a same-name
   * re-registration during the call (a hot update, a generation switch, or a
   * policy wait inside the call) cannot swap the schema, output handling, or
   * body mid-call. A by-name call freezes what live visibility resolved at
   * entry — the snapshot the model's request argued against; a call through
   * {@link executePinned} freezes the definition the caller's lease captured.
   */
  private readonly pinnedDefinitions = new WeakMap<ToolExecutionToken, ToolDefinition>();
  private readonly governedTools = new WeakSet<ToolDefinition>();
  private readonly activityByRegistration = new WeakMap<ToolDefinition, SessionActivityAction>();
  private readonly publicOwners = new Map<string, Fiber>();
  private readonly inputValidators = new WeakMap<ToolDefinition, RegisteredInput>();
  private readonly scopedInputs = new WeakMap<
    ToolDefinition,
    RegisteredInput & { readonly applies: (scope: ScopeKey) => boolean }
  >();
  private readonly pinnedInputs = new WeakMap<ToolExecutionToken, RegisteredInput>();

  private inputFor(definition: ToolDefinition, scope?: ScopeKey) {
    const alternate = this.scopedInputs.get(definition);
    return scope && alternate?.applies(scope) ? alternate : this.inputValidators.get(definition);
  }

  private readonly layers = new ScopedLayers<ToolLayer>(
    (scope) => new ToolLayer(scope),
    () => {
      this.ctx.emit('tools/change');
    }
  );

  /** Presentation for scopes that declare none; {@link presentAs} shadows it per scope. */
  private readonly defaultMode: ToolPresentationMode;

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'tools');
    this.defaultMode = config.mode ?? 'native';
    if (this.defaultMode !== 'native')
      throw new Error(
        `keeco tools: mode "${this.defaultMode}" is not supported — the KeeCo runtime composes the native presentation only ` +
          '(the upstream PTC presentation transport and its run_code executor collapse are not adopted; see docs/runtime/ADOPTION-MAP.md). ' +
          'Set tools mode to "native".'
      );
    ctx.systemPrompt.tools((context) => this.wireSchemas(context.scope));
  }

  /**
   * Present the calling scope's tools in `mode` instead of the deployment
   * default. Nearest scope on the chain wins, so a preset's standing
   * declaration covers every agent joined under it.
   *
   * Scoped only, and one declaration per scope. Under the KeeCo runtime only
   * `native` is composable — the upstream `ptc`/`both` presentations are not
   * adopted (see the module header), and requesting one fails loudly.
   * @param mode - the presentation the covered agents' models see.
   * @returns the exact disposer that restores the deployment default.
   */
  presentAs(mode: ToolPresentationMode): () => void {
    if (mode !== 'native')
      throw new Error(
        `keeco tools: presentAs("${mode}") is not supported — only the native presentation is composed ` +
          '(see docs/runtime/ADOPTION-MAP.md).'
      );
    const ctx = this.ctx;
    if (scopeOf(ctx) === undefined)
      throw new Error(
        'tools.presentAs() requires a scoped context (agent.ctx): a context-global presentation is the `mode` config field on the tools row'
      );
    return ctx.effect(
      function* (this: ToolRuntime) {
        yield this.layers.effect(
          ctx,
          (layer) => {
            if (layer.mode !== undefined)
              throw new Error(
                `tools.presentAs("${mode}") conflicts with "${layer.mode}" already declared for this scope; one composition selects one presentation`
              );
            layer.mode = mode;
            return () => {
              delete layer.mode;
            };
          },
          { label: 'tools.presentAs()' }
        );
      }.bind(this),
      'tools.presentAs()'
    );
  }

  /**
   * Build one scope's wire schemas and names for prompt-order validation.
   * Restrictions do not make known tools invalid.
   */
  private wireSchemas(scope: ScopeKey | undefined): {
    schemas: ToolSchema[];
    knownNames: string[];
  } {
    const view = this.view(scope);
    return {
      schemas: [...view.visible.values()].map((definition) =>
        this.schemaOf(definition, false, scope)
      ),
      knownNames: [...view.knownNames]
    };
  }

  /** Bind a handler to the calling Bundle's sealed contract through the normal tool registry. */
  bind(
    id: string,
    handler: (args: unknown, exec: ToolRunContext) => unknown,
    presentation?: Pick<ToolOutputDefinition, 'presentationMeta'>
  ): () => void {
    const tool = declaredTool(this.ctx.fiber, id);
    if (typeof handler !== 'function') throw new TypeError('A tool binding requires a handler');
    assertSupportedJsonSchema(tool.output);
    return this.register({
      name: tool.id,
      description: tool.description,
      parameters: tool.input,
      sideEffect: tool.effect,
      ...(tool.activity ? { activity: tool.activity } : {}),
      permissions: tool.permissions,
      output: {
        schema: tool.output,
        ...(presentation?.presentationMeta
          ? { presentationMeta: presentation.presentationMeta }
          : {}),
        render: (_args, value) => [
          { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }
        ]
      },
      execute: async (args, exec) => handler(args, exec)
    });
  }

  /**
   * Register globally or in the calling agent scope. Scoped tools shadow
   * globals; duplicates within one layer fail.
   * @param definition - tool schema, execution, and optional finalization/presentation callbacks.
   * @returns the exact disposer that unregisters the tool.
   */
  register(definition: ToolDefinition, options?: Readonly<Record<string, never>>): () => void {
    if (
      options !== undefined &&
      (options === null || typeof options !== 'object' || Object.keys(options).length)
    )
      throw new TypeError('Conditional tool registration requires an explicit host adapter');
    const name = definition.name;
    // Native/MCP inputs retain their full JSON Schema (including Zod bounds,
    // references and unions). The limited output/defineTool DSL is not their
    // wire contract. Compile once, pin it to this exact registration, and
    // validate before asking for approval or dispatching any side effect.
    const compile = ({
      parameters,
      description
    }: Pick<ToolSchema, 'parameters' | 'description'>) => {
      const inputSchema = snapshotJsonValue(parameters);
      if (!isPlainJsonRecord(inputSchema))
        throw new TypeError(`tool "${name}" must declare a JSON object input schema`);
      // The validator annotates schemas during reference resolution.
      const validator = new Validator(
        snapshotJsonValue(inputSchema) as InputJsonSchema,
        '2020-12',
        false
      );
      return { schema: deepFreeze(inputSchema), validator, description };
    };
    this.inputValidators.set(definition, compile(definition));
    if (definition.scopedInput)
      this.scopedInputs.set(definition, {
        ...compile(definition.scopedInput),
        applies: definition.scopedInput.applies
      });
    const output = definition.output;
    if (
      output === undefined ||
      typeof output !== 'object' ||
      typeof output.render !== 'function' ||
      (output.observation !== undefined && typeof output.observation !== 'function') ||
      (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')
    )
      throw new TypeError(
        `tool "${name}" must declare output { schema, render, presentationMeta? }`
      );
    assertSupportedJsonSchema(output.schema);
    const timeoutMs = definition.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
      throw new TypeError(`tool "${name}" timeoutMs must be a positive finite number`);
    const owner = this.ctx.fiber;
    const origin = pluginContractOf(owner);
    let activity = definition.activity;
    if (origin?.specVersion === '1.1') {
      const capability = origin.capabilities.find((c) => c.id === name && c.kind === 'tool');
      if (!capability || (capability.entry && capability.entry !== owner.entry?.options.id))
        throw new PluginCapabilityMismatch('Undeclared Bundle tool: ' + name);
      if (capability.permissions.length) this.governedTools.add(definition);
      activity = capability.activity ?? 'tool';
    }
    if (activity !== undefined)
      this.activityByRegistration.set(definition, sessionActivityActionSchema.parse(activity));
    return this.layers.effect(
      this.ctx,
      (layer) => {
        const remove = layer.tools.insert(name, definition);
        if (layer !== this.layers.global) return remove;
        this.publicOwners.set(name, owner);
        return () => {
          remove();
          if (!layer.tools.has(name)) this.publicOwners.delete(name);
        };
      },
      {
        label: 'tools.register()'
      }
    );
  }

  /** Read the category pinned to a specific registration, including Bundle declarations. */
  activityOf(definition: ToolDefinition): SessionActivityAction | undefined {
    return this.activityByRegistration.get(definition);
  }

  /** Read wire contracts from the public dispatch registry, restricted to the owning Loader roots. */
  pluginToolContracts(roots: ReadonlySet<Fiber>) {
    const contracts = [];
    for (const [name, definition] of this.layers.global.tools.entries()) {
      let owner = this.publicOwners.get(name);
      while (owner?.runtime && !roots.has(owner)) owner = owner.parent.fiber;
      if (!owner || !roots.has(owner)) continue;
      contracts.push({
        id: name,
        entry: owner.entry?.options.id,
        input: this.inputValidators.get(definition)!.schema,
        output: definition.output.schema,
        effect: definition.sideEffect ?? 'external-unknown',
        permissions: definition.permissions ?? []
      });
    }
    return contracts;
  }

  /**
   * Restrict global tools for the calling agent scope. Empty filters, unknown
   * names, and scope-local names fail. Restrictions intersect; scoped
   * registrations remain visible.
   * @param filter - global-tool mask: `allow` (keep only) and/or `deny` (remove).
   * @returns the exact disposer that lifts this restriction.
   */
  restrict(filter: ToolRestriction): () => void {
    const scope = scopeOf(this.ctx);
    if (scope === undefined)
      throw new Error(
        'tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead'
      );
    const allow = filter.allow;
    const deny = filter.deny;
    if (allow === undefined && deny === undefined)
      throw new Error(
        'tools.restrict({}) is a no-op: pass `allow` and/or `deny` (an empty filter is almost always a materialized-empty-config bug)'
      );
    const compiled: CompiledRestriction = {
      ...(allow !== undefined ? { allow: new Set(allow) } : {}),
      ...(deny !== undefined ? { deny: new Set(deny) } : {})
    };
    const known = this.view(scope).restrictableNames;
    const unknown = [...(allow ?? []), ...(deny ?? [])].filter((name) => !known.has(name));
    if (unknown.length > 0)
      throw new Error(
        `tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${unknown
          .map((n) => `"${n}"`)
          .join(', ')}; known global tools: ${[...known].sort().join(', ') || '(none)'}`
      );
    return this.layers.effect(this.ctx, (layer) => layer.restrictions.append(compiled), {
      label: 'tools.restrict()'
    });
  }

  /**
   * Register a monotonic guard after the extensible `tools/pre-execute`
   * waterfall. A plain-context guard applies globally; one registered through
   * `agent.ctx` applies only to that agent. Any matching guard may deny by
   * returning a reason, while no guard can force-allow a call another guard
   * denied. The exact effect disposer is returned for ordered ownership and
   * HMR cleanup.
   * @param guard - synchronous check; a returned string denies the execution.
   * @returns the exact disposer that unregisters the guard.
   */
  guard(guard: ToolGuard): () => void {
    return this.layers.effect(this.ctx, (layer) => layer.guards.append(guard), {
      label: 'tools.guard()',
      notify: false
    });
  }

  /** A hidden tool must not expose its schema through argument errors, even
   * when a pre-execute listener short-circuits the normal waterfall. */
  guardAvailability(guard: ToolAvailabilityGuard): () => void {
    if (scopeOf(this.ctx) === undefined) throw new Error('agent scope required');
    return this.layers.effect(this.ctx, (layer) => layer.availability.append(guard), {
      label: 'tools.guardAvailability()',
      notify: false
    });
  }

  /** First monotonic denial from the global then the scope chain's guard layers, farthest first. */
  private guardReason(exec: Readonly<ToolExecution>): string | undefined {
    const globalReason = this.layers.global.guardReason(exec);
    if (globalReason !== undefined) return globalReason;
    if (exec.agent === undefined) return undefined;
    for (const layer of this.layers.chainLayers(exec.agent)) {
      const reason = layer.guardReason(exec);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  /**
   * Resolve every registry fact one scope needs in one layer traversal. The
   * visible map applies restrictions to the INHERITED surface, then the
   * scope's own registrations; the other sets retain the pre-restriction facts
   * needed by restriction and prompt-order validation.
   *
   * A restriction filters what a scope inherits — the global layer and every
   * ancestor layer on its chain — and never what its OWN layer registers.
   * That exemption is what a per-child capability filter has to keep intact:
   * a delegation runtime registers a child's structured-output tool into the
   * child's own layer, and a filter naming the capabilities the child may use
   * must not strip the machinery it answers through.
   *
   * Reading the exempt set as "the global layer" instead of "not mine" held
   * only while every model-facing tool sat in the host composition. Once
   * presets moved them onto the agent plane they became an ANCESTOR
   * contribution, so a child's filter silently stopped constraining anything
   * it was given.
   * @param scope - the viewing scope (the agent), or undefined for the global view.
   * @returns the complete derived view for that scope.
   */
  private view(scope: ScopeKey | undefined): ToolView {
    const layers = this.layers.chainLayers(scope);
    const own = this.layers.peek(scope);
    const inherited = new Map(this.layers.global.tools.entries());
    for (const layer of layers) {
      if (layer === own) continue;
      for (const [name, definition] of layer.tools.entries()) inherited.set(name, definition);
    }
    const visible = new Map<string, ToolDefinition>();
    const knownNames = new Set<string>();
    const restrictableNames = new Set<string>();
    for (const [name, definition] of inherited) {
      knownNames.add(name);
      restrictableNames.add(name);
      if (layers.every((layer) => layer.admits(name))) visible.set(name, definition);
    }
    if (own !== undefined)
      for (const [name, definition] of own.tools.entries()) {
        knownNames.add(name);
        visible.set(name, definition);
      }
    return { visible, knownNames, restrictableNames };
  }

  /** Read the same visible definitions used by lookup and dispatch. Global
   * callers cannot enumerate agent-local or private service registries. */
  definitions(scope?: ScopeKey): readonly ToolDefinition[] {
    return [...this.view(scope).visible.values()];
  }

  get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    // Only exact-scope registrations are exempt from inherited visibility restrictions.
    const own = this.layers.peek(scope)?.tools.get(name);
    if (own) return own;
    let definition = this.layers.global.tools.get(name);
    for (const layer of this.layers.chainLayers(scope)) {
      if (!layer.admits(name)) return undefined;
      definition = layer.tools.get(name) ?? definition;
    }
    return definition;
  }

  /**
   * Resolve the definition that MAY EXECUTE for a call. The registry view
   * (`get`) is presentation-agnostic; this boundary exists so a future
   * presentation collapse has one operation-level home shared with
   * {@link createExecution}. Under the native-only KeeCo runtime the two are
   * equivalent; denial still surfaces as `UNKNOWN_TOOL` through the executor,
   * matching an absent definition.
   * @param name - the tool name as registered.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @param nested - whether the call is a transport sub-dispatch, not a model-direct call.
   * @returns the definition that may run, or undefined when the call must be rejected.
   */
  private resolveExecution(
    name: string,
    scope: ScopeKey | undefined,
    _nested: boolean
  ): ToolDefinition | undefined {
    return this.get(name, scope);
  }

  /**
   * Resolve the definition for one IN-FLIGHT execution: its entry-frozen
   * snapshot by correlation token, then live visibility for an execution that
   * minted without one (only possible on legacy paths that never dispatch).
   * A frozen execution whose name no longer matches the snapshot refuses
   * (undefined → `UNKNOWN_TOOL`) rather than falling back to a live
   * definition the call never accepted.
   */
  private resolveFor(
    exec: Readonly<Pick<ToolRunContext, 'token' | 'name' | 'agent' | 'parent'>>
  ): ToolDefinition | undefined {
    const pinned = this.pinnedDefinitions.get(exec.token);
    if (pinned !== undefined) return pinned.name === exec.name ? pinned : undefined;
    return this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined);
  }

  /** Read only the entry-frozen metadata of this execution, never a newer registration. */
  dispatchFacts(exec: Readonly<Pick<ToolExecution, 'token' | 'name' | 'agent' | 'parent'>>): {
    readonly confirmStreamingRead?: () => Promise<boolean>;
    readonly name: string;
    readonly parameters: ToolSchema['parameters'];
    readonly executionPin?: ToolDefinition['executionPin'];
    readonly businessOperation?: ToolDefinition['businessOperation'];
    readonly operationEvidence?: ToolDefinition['operationEvidence'];
    readonly display?: ToolDefinition['display'];
    readonly activity?: SessionActivityAction;
    readonly sessionRole?: ToolDefinition['sessionRole'];
    readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
    readonly effects?: ToolDefinition['effects'];
    /** The definition prepares its arguments, so a replay has to bind the recorded ones. */
    readonly prepares?: true;
    /** What the model sent, once preparation has replaced it. */
    readonly requestedArguments?: Record<string, unknown>;
  } | null {
    const definition = this.pinnedDefinitions.get(exec.token);
    if (!definition || definition.name !== exec.name) return null;
    const input = this.pinnedInputs.get(exec.token);
    if (!input) return null;
    const confirmStreamingRead = this.streamingExecutions.get(exec.token);
    const activity = this.activityOf(definition);
    return {
      ...(confirmStreamingRead ? { confirmStreamingRead } : {}),
      name: definition.name,
      ...(definition.display ? { display: migrateToolDisplay(definition.display) } : {}),
      ...(activity ? { activity } : {}),
      ...(definition.sessionRole ? { sessionRole: definition.sessionRole } : {}),
      parameters: input.schema,
      ...(definition.executionPin ? { executionPin: definition.executionPin } : {}),
      ...(definition.businessOperation ? { businessOperation: definition.businessOperation } : {}),
      ...(definition.operationEvidence ? { operationEvidence: definition.operationEvidence } : {}),
      sideEffect: definition.sideEffect ?? 'external-unknown',
      ...(definition.effects ? { effects: definition.effects } : {}),
      ...(definition.prepare ? { prepares: true } : {}),
      ...(this.requestedArguments.has(exec.token)
        ? {
            requestedArguments: this.requestedArguments.get(exec.token) as Record<string, unknown>
          }
        : {})
    };
  }

  /**
   * Replace the model's arguments with prepared ones. Only a call that no policy
   * has seen can change, so an approval always covers what runs.
   */
  bindArguments(exec: Readonly<ToolExecution>, prepared: unknown): void {
    if (!this.unboundArguments.delete(exec))
      throw new Error('tool arguments are already bound to this call');
    const value = snapshotJsonValue(prepared);
    if (value === undefined) throw new TypeError('prepared arguments must be lossless JSON');
    if (deepEqualJson(value, exec.arguments)) return;
    this.requestedArguments.set(exec.token, exec.arguments);
    (exec as { arguments: unknown }).arguments = deepFreeze(value);
  }

  /** Snapshot dispatch output and execution-deferred context for a durable
   * receipt. This is pre-post-policy data, never a final model projection. */
  captureDispatchResult(exec: ToolRunContext, result: ToolExecutionResult): ToolExecutionResult {
    const deferred = this.deferredContexts.get(exec);
    if (deferred === undefined) throw new Error('tool execution state is unavailable');
    const contexts = new Map<string, UserMessage>();
    for (const context of [...deferred, ...(result.additionalContexts ?? [])]) {
      const previous = contexts.get(context.id);
      if (previous && !deepEqualJson(previous, context))
        throw new Error('tool deferred context identity conflict');
      contexts.set(context.id, context);
    }
    const captured = this.materializeFinalResult({
      ...result,
      ...(contexts.size ? { additionalContexts: [...contexts.values()] } : {})
    });
    // A durability wrapper must not bless another wrapper's authored value.
    // Only preserve canonical status that already belongs to this execution.
    return this.canonicalResults.get(result) === exec.token
      ? this.markCanonical(exec, captured)
      : captured;
  }

  /**
   * Project visible definitions onto the allowlisted model-facing schema fields,
   * excluding execution and presentation callbacks.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @param options - borrow frozen registration parameters when projecting before detaching.
   * @returns one schema per visible tool, detached by default.
   */
  schemas(scope?: ScopeKey, options?: { readonly shareFrozenParameters: true }): ToolSchema[] {
    return [...this.view(scope).visible.values()].map((definition) =>
      this.schemaOf(definition, !options?.shareFrozenParameters, scope)
    );
  }

  /** Capture scoped definitions and their detached model schemas from the same registry view. */
  schemaEntries(scope?: ScopeKey): { definition: ToolDefinition; schema: ToolSchema }[] {
    return Array.from(this.view(scope).visible.values(), (definition) => ({
      definition,
      schema: this.schemaOf(definition, true, scope)
    }));
  }

  /** Project one definition onto the model-facing schema fields. */
  private schemaOf(
    definition: ToolDefinition,
    detachParameters: boolean,
    scope?: ScopeKey
  ): ToolSchema {
    const { name, deferLoading } = definition;
    const { schema: parameters, description } = this.inputFor(definition, scope)!;
    const detached = detachParameters ? snapshotJsonValue(parameters) : parameters;
    if (detached === undefined)
      throw new Error(`tool "${name}" parameters must be lossless JSON before schema projection`);
    return {
      name,
      description,
      parameters: detached as Record<string, unknown>,
      ...(deferLoading === true ? { deferLoading } : {})
    };
  }

  /**
   * Classify a pending call through the caller's visible tool definition. Only
   * an exact `true` is parallel; unknown, hidden, undeclared, invalid, or
   * throwing classifiers are exclusive.
   * @param exec - call name, parsed arguments, and optional agent scope.
   * @returns the fail-closed scheduling mode.
   */
  executionMode(exec: ToolExecutionInput): ToolExecutionMode {
    const tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined);
    if (!tool?.isConcurrencySafe) return { kind: 'exclusive' };
    try {
      return tool.isConcurrencySafe(exec.arguments) === true
        ? { kind: 'parallel' }
        : { kind: 'exclusive' };
    } catch {
      return { kind: 'exclusive' };
    }
  }

  /**
   * Execute through pre-policy, guards, around-dispatch, post-policy,
   * definition-owned content finalization, and final notification. Tool and
   * listener failures resolve as materialized error results; an invisible tool
   * reports `UNKNOWN_TOOL`. The returned outcome is the same lossless, frozen
   * snapshot final observers receive. Cancellation arriving after entry and
   * before final result materialization skips a not-yet-started body with
   * `ABORTED_BEFORE_DISPATCH` or replaces a successful started outcome with
   * `ABORTED`; already-started work is still drained and may retain a
   * tool-owned structured error.
   * @param exec - the typed same-process call input. The registry assigns its
   *   correlation token before policy begins.
   * @returns the materialized final result.
   */
  async execute(exec: ToolExecutionInput): Promise<ToolExecutionResult> {
    const prepared = await this.prepareExecution(exec, (value) => value);
    return this.completeScheduledExecution(prepared);
  }

  /**
   * Execute one call against a definition the CALLER captured — a lease's pin
   * (US05-5/C07.8) — instead of re-resolving by name at every stage. The full
   * governance pipeline still runs (pre-execute waterfall, guards,
   * around-dispatch, post-execute, result notification); only the resolved
   * definition is frozen, so waiting on a policy decision (an approval ask, an
   * async listener) can never re-resolve the same name onto a different
   * implementation. Definition, parameter schema, output validation, rendering,
   * and execution body stay one consistent snapshot for the whole call.
   *
   * A pin whose definition name does not match the call refuses as
   * `UNKNOWN_TOOL` rather than executing something else. Pinned execution is
   * an in-process first-party seam on the same trust level as registration
   * itself — it is not a tenant boundary.
   * @param definition - the registry definition captured when the lease was granted.
   * @param exec - the typed same-process call input.
   * @returns the materialized final result.
   */
  async executePinned(
    definition: ToolDefinition,
    exec: ToolExecutionInput
  ): Promise<ToolExecutionResult> {
    if (definition.name !== exec.name) throw new ToolNotFoundError(exec.name);
    const prepared = await this.prepareExecution(exec, (value) => value, definition);
    return this.completeScheduledExecution(prepared);
  }

  private async completeScheduledExecution(
    prepared: ScheduledToolPreparation
  ): Promise<ToolExecutionResult> {
    switch (prepared.kind) {
      case 'dispatch': {
        const dispatched = await this.dispatchScheduledExecution(prepared.exec);
        return dispatched.kind === 'post-result'
          ? await this.finalizeScheduledExecution(prepared.exec, dispatched.result)
          : this.finishScheduledExecution(prepared.exec, dispatched.result);
      }
      case 'post-result':
        return await this.finalizeScheduledExecution(prepared.exec, prepared.result);
      case 'final-result':
        return this.finishScheduledExecution(prepared.exec, prepared.result);
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        return assertNever(prepared, 'scheduled tool preparation');
    }
  }

  /** One half-built execution before its arguments crossed the lossless boundary. */
  private createExecution(
    exec: ToolExecutionInput,
    visible: ToolDefinition | undefined
  ):
    | { kind: 'ready'; exec: ToolRunContext }
    | { kind: 'final-result'; exec: ToolRunContext; result: ToolExecutionResult } {
    const deferredContexts: UserMessage[] = [];
    const token = createExecutionToken();
    const callId = exec.callId;
    const rootCallId = exec.rootCallId ?? callId;
    const name = exec.name;
    const agent = exec.agent;
    const parent = exec.parent;
    const signal = exec.signal;
    const concludingExecutions = this.concludingExecutions;
    const base = {
      token,
      callId,
      rootCallId,
      name,
      signal,
      ...(exec.authority !== undefined ? { authority: Object.freeze({ ...exec.authority }) } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(exec.unattended ? { unattended: true as const } : {}),
      deferContext(context: UserMessage) {
        deferredContexts.push(context);
      },
      concludeTurn() {
        concludingExecutions.add(this as unknown as ToolRunContext);
      }
    };
    const capturedFinalizer = visible?.finalizeContent?.bind(visible);
    const capturedProjector = visible?.projectContent?.bind(visible);
    const finalizerFor = () => capturedFinalizer;
    let rejectedArguments: unknown;
    try {
      const detached = snapshotJsonValue(exec.arguments);
      if (detached === undefined)
        throw new TypeError('tool execution arguments must be losslessly JSON-serializable');
      // A schema refusal still needs the exact, detached invocation in its durable receipt.
      // Otherwise a later Session cannot authenticate the failed call's history.
      rejectedArguments = deepFreeze(detached);
      const registeredInput = visible ? this.inputFor(visible, base.agent) : undefined;
      const argumentsValue = registeredInput
        ? coerceJsonSchemaValue(registeredInput.schema, detached)
        : detached;
      if (visible) {
        if (!registeredInput) throw new TypeError('tool input validator unavailable');
        const result = registeredInput.validator.validate(argumentsValue);
        const violations = result.valid
          ? []
          : result.errors.map((error) => `${error.instanceLocation}: ${error.error}`);
        if (violations.length) throw new ToolArgsError(violations);
      }
      const execution = {
        ...base,
        arguments: deepFreeze(argumentsValue)
      } as ToolRunContext;
      // Every execution freezes its resolved definition for the whole call
      // (US05-5): the entry snapshot — the lease's pin, or what live
      // visibility resolved for a by-name call — is what dispatch and every
      // later stage re-read by token. The call's arguments were produced
      // against the schema visible at entry; a mid-call same-name swap must
      // not execute a different contract.
      if (visible !== undefined && registeredInput) {
        this.pinnedDefinitions.set(execution.token, visible);
        this.pinnedInputs.set(execution.token, registeredInput);
      }
      this.deferredContexts.set(execution, deferredContexts);
      this.contentFinalizers.set(execution, finalizerFor());
      this.contentProjectors.set(execution, capturedProjector);
      this.cancellationStates.set(execution, {
        callerSignal: signal,
        bodyInvoked: false
      });
      return { kind: 'ready', exec: execution };
    } catch (error) {
      const execution = {
        ...base,
        arguments: rejectedArguments
      } as unknown as ToolRunContext;
      this.contentFinalizers.set(execution, finalizerFor());
      return { kind: 'final-result', exec: execution, result: toolErrorResult(error) };
    }
  }

  /**
   * Run the ordered pre-execute and monotonic guard stages for the scheduler.
   * @param input - the caller-supplied execution input.
   * @returns the prepared execution plus the next scheduler stage.
   * @internal
   */
  private async prepareScheduledExecution(
    input: ToolExecutionInput,
    questions?: ToolQuestionQueue
  ): Promise<ScheduledToolPreparation> {
    return this.prepareExecution(input, (prepared) => prepared, undefined, undefined, questions);
  }

  private async streamRead(
    input: ToolExecutionInput,
    admitted: () => void,
    confirm: () => Promise<boolean>
  ) {
    const tool = this.get(input.name, input.agent);
    if (
      tool?.streamingRead !== true ||
      tool.sideEffect !== 'none' ||
      this.executionMode(input).kind !== 'parallel' ||
      input.signal.aborted
    )
      return;
    // Pin exactly the audited registration. A refusal (including an ask on
    // the final policy revision check) leaves normal ordered dispatch in charge.
    const prepared = await this.prepareExecution<ScheduledToolPreparation | undefined>(
      input,
      (value) => value,
      tool,
      { defer: () => undefined, confirm }
    );
    if (
      prepared?.kind !== 'dispatch' ||
      input.signal.aborted ||
      !deepEqualJson(prepared.exec.arguments, input.arguments)
    )
      return;
    const result = await this.dispatchScheduledExecution(prepared.exec, admitted);
    return result && { exec: prepared.exec, result };
  }

  private async prepareExecution<R>(
    input: ToolExecutionInput,
    next: (prepared: ScheduledToolPreparation) => Promise<R> | R,
    pinned?: ToolDefinition,
    streaming?: { defer: () => R; confirm: () => Promise<boolean> },
    questions?: ToolQuestionQueue
  ): Promise<R> {
    const visible = pinned ?? this.get(input.name, input.agent);
    const created = this.createExecution(input, visible);
    const exec = created.exec;
    if (exec.agent) {
      for (const layer of this.layers.chainLayers(exec.agent)) {
        for (const guard of layer.availability.values()) {
          if (exec.signal.aborted)
            return next({ kind: 'final-result', exec, result: toolAbortedBeforeDispatchResult() });
          let denial;
          try {
            denial = await guard(
              {
                name: exec.name,
                signal: exec.signal,
                ...(exec.parent ? { parent: exec.parent } : {}),
                ...(exec.unattended ? { unattended: true as const } : {})
              },
              visible
            );
          } catch (error) {
            this.contentFinalizers.delete(exec);
            return next({ kind: 'final-result', exec, result: this.executionFailure(exec, error) });
          }
          if (!denial) continue;
          if (streaming) return streaming.defer();
          this.contentFinalizers.delete(exec);
          return next({
            kind: 'final-result',
            exec,
            result: toolDenialResult(denial.reason, denial.info)
          });
        }
      }
    }
    if (created.kind !== 'ready') return await next(created);
    if (streaming) this.streamingExecutions.set(exec.token, streaming.confirm);
    if (this.callerCancelled(exec))
      return await next({
        kind: 'final-result',
        exec,
        result: toolAbortedBeforeDispatchResult()
      });
    this.unboundArguments.add(exec);
    try {
      const carrier = scopeTarget(this, exec.agent);
      let gate = await this.ctx.waterfall(carrier, 'tools/pre-execute', exec, () =>
        Promise.resolve({ kind: 'allow' } as PreToolDecision)
      );
      const explicitAsk = gate.kind === 'ask';
      if (gate.kind === 'ask')
        this.explicitConfirmations.set(exec, gate.reason || '此工具要求逐次确认。');
      // Host approval is outside the extensible waterfall: a plugin returning
      // allow without next() must not bypass the run's approval policy.
      const approval = this.ctx.get('approval');
      if (gate.kind === 'allow' || gate.kind === 'ask') {
        const facts = this.dispatchFacts(exec);
        // An unresolved name has no executable contract to approve. Refuse it
        // before dispatch so the host records a not-dispatched UNKNOWN_TOOL
        // receipt, rather than misclassifying it as a missing security pin.
        if (!facts)
          return await next({
            kind: 'post-result',
            exec,
            result: toolErrorResult(new ToolNotFoundError(exec.name))
          });
        const prepare = visible?.prepare;
        if (prepare && this.unboundArguments.has(exec)) {
          try {
            this.bindArguments(exec, await prepare.call(visible, exec.arguments, exec));
          } catch (error) {
            return await next({
              kind: 'post-result',
              exec,
              result: this.executionFailure(exec, error)
            });
          }
          if (this.callerCancelled(exec))
            return await next({
              kind: 'post-result',
              exec,
              result: toolAbortedBeforeDispatchResult()
            });
        }
        this.unboundArguments.delete(exec);
        const required = approval?.check
          ? await approval.check(exec, facts, this.explicitConfirmations.get(exec))
          : { kind: 'deny' as const, reason: 'tool_approval_unavailable' };
        if (
          (required?.kind === 'allow' || required?.kind === 'ask') &&
          required.approvalRevision !== undefined
        )
          this.requiresDispatchRecheck.add(exec);
        if (required && (gate.kind === 'allow' || required.kind !== 'allow')) gate = required;
      }
      if (streaming && gate.kind !== 'allow') return streaming.defer();
      if (gate.kind === 'ask' && (await questions?.next()) && !explicitAsk) {
        // The earlier answer may have settled this question or changed its terms.
        gate = (await approval?.check?.(exec, this.dispatchFacts(exec))) ?? gate;
        if (gate.kind === 'allow' && gate.approvalRevision !== undefined)
          this.requiresDispatchRecheck.add(exec);
      }
      const askResolution =
        gate.kind === 'ask'
          ? await this.serviceAsk(exec, gate, !explicitAsk, false, questions?.withdrawn)
          : { decision: gate as PreToolDecision, approvalCancelled: false };
      const { decision } = askResolution;
      if (this.callerCancelled(exec) && askResolution.approvalCancelled)
        return await next({
          kind: 'post-result',
          exec,
          result: toolAbortedBeforeDispatchResult()
        });
      if (decision.kind === 'cancel')
        return await next({
          kind: 'post-result',
          exec,
          result: toolAbortedBeforeDispatchResult(undefined, decision.reason)
        });
      const denialReason = decision.kind === 'allow' ? this.guardReason(exec) : decision.reason;
      const denialInfo = decision.kind === 'deny' ? decision.info : undefined;
      if (denialReason !== undefined)
        return await next({
          kind: 'post-result',
          exec,
          result: this.materializeFinalResult(toolDenialResult(denialReason, denialInfo))
        });
      if (this.callerCancelled(exec))
        return await next({
          kind: 'post-result',
          exec,
          result: toolAbortedBeforeDispatchResult()
        });
      return await next({
        kind: 'dispatch',
        exec
      });
    } catch (error) {
      return await next({
        kind: 'final-result',
        exec,
        result: this.executionFailure(exec, error)
      });
    }
  }

  private executionFailure(exec: ToolRunContext, error: unknown): ToolExecutionFailure {
    const signal = this.cancellationStates.get(exec)?.callerSignal;
    // A guard may throw the abort reason. Preserve independent failures racing cancellation.
    if (!this.dispatchedExecutions.has(exec) && signal?.aborted && error === signal.reason)
      return toolAbortedBeforeDispatchResult();
    return toolErrorResult(error);
  }

  /** Whether the original caller signal is currently aborted. */
  private callerCancelled(exec: ToolRunContext): boolean {
    const state = this.cancellationStates.get(exec);
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined)
      throw new Error('tool registry scheduler invariant violated: missing cancellation state');
    return state.callerSignal.aborted;
  }

  /** Canonical cancellation outcome selected by whether the tool body started. */
  private cancellationResult(
    exec: ToolRunContext,
    prior?: ToolExecutionResult
  ): ToolExecutionResult {
    const state = this.cancellationStates.get(exec);
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined)
      throw new Error('tool registry scheduler invariant violated: missing cancellation state');
    return state.bodyInvoked ? toolAbortedResult(prior) : toolAbortedBeforeDispatchResult(prior);
  }

  /**
   * Dispatch the registered body with the original caller signal fused back
   * into any around-wrapper replacement. Cancellation never abandons the body:
   * a started promise reaches quiescence before its outcome becomes `ABORTED`.
   */
  private async dispatchToolBody(exec: ToolRunContext): Promise<ToolExecutionResult> {
    const state = this.cancellationStates.get(exec);
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined)
      throw new Error('tool registry scheduler invariant violated: missing cancellation state');
    const wrapperSignal = exec.signal;
    const fused = fuseToolSignals(state.callerSignal, wrapperSignal);
    const signal = fused.signal;
    if (isAborted(signal)) {
      fused.dispose();
      return toolAbortedBeforeDispatchResult();
    }
    const mutableExec = exec as ToolDispatchExecution;
    mutableExec.signal = signal;
    try {
      const tool = this.resolveFor(exec);
      if (!tool) throw new ToolNotFoundError(exec.name);
      if (this.governedTools.has(tool)) {
        const gate = this.ctx.get('approval')?.authorizeDeclared;
        if (!gate) throw new Error('plugin_permission_authority_unavailable');
        const access = await gate(exec);
        signal.throwIfAborted();
        if (access)
          Object.defineProperty(exec, 'requestResource', { value: access, configurable: true });
      }
      state.bodyInvoked = true;
      const end = startHarnessTiming('tool.execute');
      let returned: unknown;
      try {
        returned = await tool.execute(exec.arguments, exec);
      } finally {
        end?.();
      }
      const result = this.createSuccessResult(exec, tool, returned);
      return isAborted(signal) ? toolAbortedResult(result) : result;
    } catch (error) {
      return toolErrorResult(error);
    } finally {
      fused.dispose();
      mutableExec.signal = wrapperSignal;
    }
  }

  /**
   * Run around-dispatch and the tool body. Tool and unknown-tool failures still
   * receive post-execute; pipeline failures are already final.
   * @param exec - the prepared execution.
   * @returns whether the result still needs post-execute.
   * @internal
   */
  private dispatchScheduledExecution(exec: ToolRunContext): Promise<ScheduledToolDispatch>;
  private dispatchScheduledExecution(
    exec: ToolRunContext,
    admitStreamedRead: () => void
  ): Promise<ScheduledToolDispatch | undefined>;
  private async dispatchScheduledExecution(
    exec: ToolRunContext,
    admitStreamedRead?: () => void
  ): Promise<ScheduledToolDispatch | undefined> {
    try {
      // Queued executions may have been prepared before a permission change.
      // Recheck before entering the dispatch ledger; already-started bodies continue.
      if (this.requiresDispatchRecheck.has(exec)) {
        const approval = this.ctx.get('approval');
        let current = approval?.check
          ? await approval.check(
              exec,
              this.dispatchFacts(exec),
              this.explicitConfirmations.get(exec)
            )
          : { kind: 'deny' as const, reason: 'tool_approval_unavailable' };
        if (admitStreamedRead && current?.kind !== 'allow') return undefined;
        if (current?.kind === 'ask') {
          const previous = this.approvedOnce.get(exec);
          if (!previous) current = (await this.serviceAsk(exec, current, true)).decision;
          else if (!this.sameApprovalScope(previous, current))
            current = { kind: 'deny', reason: '此调用需要新的资源授权，请按当前范围重新发起。' };
        }
        if (current?.kind === 'deny')
          return {
            kind: 'post-result',
            result: this.materializeFinalResult({
              content: [{ type: 'text', text: `Error: ${current.reason}` }],
              isError: true,
              error: {
                message: current.reason,
                ...(current.info ? { info: current.info } : {})
              }
            } as ToolExecutionFailure)
          };
        if (current?.kind === 'cancel' || this.callerCancelled(exec))
          return { kind: 'post-result', result: toolAbortedBeforeDispatchResult() };
      }
      const mutableExec = exec as ToolDispatchExecution;
      const carrier = scopeTarget(this, exec.agent);
      admitStreamedRead?.();
      this.dispatchedExecutions.add(exec);
      const result = await this.ctx.waterfall(carrier, 'tools/execute', mutableExec, () =>
        this.dispatchToolBody(exec)
      );
      const normalized = this.normalizeDispatchResult(exec, result);
      // The body may have deferred private context before its provisional value was discarded.
      if (admitStreamedRead && normalized.isError && normalized.error.info?.code === 'ABORTED')
        return { kind: 'final-result', result: normalized };
      const resultWithDeferredContexts = this.captureDispatchResult(exec, normalized);
      return {
        kind: 'post-result',
        result:
          this.callerCancelled(exec) && !resultWithDeferredContexts.isError
            ? this.cancellationResult(exec, resultWithDeferredContexts)
            : resultWithDeferredContexts
      };
    } catch (error) {
      return { kind: 'final-result', result: this.executionFailure(exec, error) };
    }
  }

  private sameApprovalScope(
    answered: Extract<PreToolDecision, { kind: 'ask' }>,
    current: Extract<PreToolDecision, { kind: 'ask' }>
  ): boolean {
    return (
      !current.requiresAuthorization ||
      (answered.requiresAuthorization === true && answered.delegationKey === current.delegationKey)
    );
  }

  /**
   * Run ordered post-execute, then apply definition-owned content finalization,
   * materialize, and notify the final outcome.
   * @param exec - the prepared execution.
   * @param result - dispatch/pre result that still needs post-execute.
   * @returns the materialized final result.
   * @internal
   */
  private async finalizeScheduledExecution(
    exec: ToolRunContext,
    result: ToolExecutionResult
  ): Promise<ToolExecutionResult> {
    try {
      const project = this.contentProjectors.get(exec);
      this.contentProjectors.delete(exec);
      const content = project?.(exec, result);
      const projected =
        content === undefined
          ? result
          : this.markCanonical(exec, this.materializeFinalResult({ ...result, content }));
      const postResult = await this.postExecute(exec, projected);
      return this.finishScheduledExecution(
        exec,
        this.callerCancelled(exec) && !postResult.isError
          ? this.cancellationResult(exec, postResult)
          : postResult
      );
    } catch (error) {
      return this.finishScheduledExecution(exec, toolErrorResult(error));
    }
  }

  /**
   * Materialize the candidate, apply definition-owned content finalization,
   * then materialize and notify the authoritative result.
   * @param exec - the prepared execution.
   * @param result - final result.
   * @returns the materialized final result.
   * @internal
   */
  private async finishScheduledExecution(
    exec: ToolRunContext,
    result: ToolExecutionResult
  ): Promise<ToolExecutionResult> {
    let materializedResult: ToolExecutionResult;
    try {
      materializedResult = this.materializeFinalResult(result);
    } catch (error) {
      materializedResult = this.materializeFinalResult(toolErrorResult(error));
    }
    let finalResult: ToolExecutionResult;
    try {
      finalResult = this.materializeFinalResult(this.applyFinalContent(exec, materializedResult));
    } catch (error) {
      finalResult = this.materializeFinalResult(toolErrorResult(error));
    }
    try {
      await this.ctx.parallel(
        scopeTarget(this, exec.agent),
        'tools/commit',
        Object.freeze(exec),
        finalResult,
        Object.freeze({ dispatched: this.dispatchedExecutions.has(exec) })
      );
    } catch (cause) {
      // Cordis may aggregate failures without a message. Keep a stable terminal
      // reason while retaining the storage failure for host diagnostics.
      throw new Error('native_tool_result_commit_failed', { cause });
    }
    this.notifyResult(exec, finalResult);
    return finalResult;
  }

  /** Apply the snapshotted tool-owned content transform without exposing other result fields. */
  private applyFinalContent(
    exec: ToolRunContext,
    result: ToolExecutionResult
  ): ToolExecutionResult {
    const finalizeContent = this.contentFinalizers.get(exec);
    if (finalizeContent === undefined) return result;
    const content = finalizeContent(exec, result);
    return content === undefined ? result : { ...result, content };
  }

  /** Notify observers without exposing a mutation or error channel into the outcome. */
  private notifyResult(exec: ToolRunContext, result: ToolExecutionResult): void {
    Object.freeze(exec);
    const { name: toolName, callId } = exec;
    const reportFailure = (error: unknown): void => {
      this.ctx.logger.warn(
        `tool "${toolName}" (${callId}): tools/result observer failed: ${errorMessage(error)}`
      );
    };
    const callbacks = this.ctx.events.dispatch('emit', [
      scopeTarget(this, exec.agent),
      'tools/result',
      exec,
      result
    ]);
    for (const callback of callbacks) {
      try {
        const returned = (
          callback as (
            exec: Readonly<ToolExecution>,
            result: Readonly<ToolExecutionResult>
          ) => unknown
        )(exec, result);
        Promise.resolve(returned).catch(reportFailure);
      } catch (error) {
        reportFailure(error);
      }
    }
  }

  private async serviceAsk(
    exec: ToolRunContext,
    ask: Extract<PreToolDecision, { kind: 'ask' }>,
    policyOnly = false,
    rechecked = false,
    withdrawn?: AbortSignal
  ): Promise<{ decision: PreToolDecision; approvalCancelled: boolean }> {
    if (exec.unattended)
      return {
        decision: {
          kind: 'deny',
          reason: '此操作需要用户确认，不能在脚本中执行。请直接调用该工具。',
          info: { name: 'ApprovalRequiredError', code: 'APPROVAL_REQUIRED' }
        },
        approvalCancelled: false
      };
    const approval = this.ctx.get('approval');
    if (approval === undefined)
      return {
        decision: {
          kind: 'deny',
          reason: ask.reason ?? `tool "${exec.name}" requires approval (not yet supported)`
        },
        approvalCancelled: false
      };
    if (exec.agent === undefined)
      return {
        decision: {
          kind: 'deny',
          reason: `tool "${exec.name}" requires approval, but the call has no agent to route it through`
        },
        approvalCancelled: false
      };
    const request: Parameters<ApprovalService['request']>[0] = {
      agent: exec.agent,
      toolName: exec.name,
      callId: exec.callId,
      ...(ask.reason !== undefined ? { reason: ask.reason } : {}),
      ...(!policyOnly
        ? { approvalReason: 'mandatory-confirmation' as const }
        : ask.approvalReason
          ? { approvalReason: ask.approvalReason }
          : {}),
      ...(policyOnly && ask.delegationKey ? { delegationKey: ask.delegationKey } : {}),
      ...(ask.displayReason !== undefined ? { displayReason: ask.displayReason } : {}),
      arguments: exec.arguments,
      ...(policyOnly
        ? {
            recheck: () =>
              this.ctx.get('approval')?.check?.(exec, this.dispatchFacts(exec)) ??
              Promise.resolve({ kind: 'deny' as const, reason: 'tool_approval_unavailable' })
          }
        : {}),
      ...(policyOnly &&
      ask.approvalReason !== 'mandatory-confirmation' &&
      !ask.requiresAuthorization &&
      ask.approvalRevision !== undefined
        ? {
            policyRevision: ask.approvalRevision,
            policySideEffect: this.dispatchFacts(exec)?.sideEffect ?? 'external-unknown'
          }
        : {}),
      signal: withdrawn ? AbortSignal.any([exec.signal, withdrawn]) : exec.signal
    };
    const end = startHarnessTiming('tool.approvalWait');
    let outcome: ApprovalOutcome;
    try {
      outcome = await approval.request(request);
    } finally {
      end?.();
    }
    switch (outcome) {
      case 'input-changed':
        return { decision: toolInputChanged(), approvalCancelled: false };
      case 'allowed-by-policy':
      case 'allowed-once': {
        if (outcome === 'allowed-once') this.approvedOnce.set(exec, ask);
        else if (!policyOnly)
          return {
            decision: { kind: 'deny', reason: 'explicit_tool_approval_required' },
            approvalCancelled: false
          };
        // Waiting for a human may outlive membership or session authority.
        const currentApproval = this.ctx.get('approval');
        const current = currentApproval?.check
          ? await currentApproval.check(
              exec,
              this.dispatchFacts(exec),
              this.explicitConfirmations.get(exec)
            )
          : { kind: 'deny' as const, reason: 'tool_approval_unavailable' };
        if (current?.kind === 'deny' || current?.kind === 'cancel')
          return { decision: current, approvalCancelled: current.kind === 'cancel' };
        if (current?.kind === 'ask') {
          if (outcome === 'allowed-once' && !this.sameApprovalScope(ask, current))
            return {
              decision: { kind: 'deny', reason: '此调用需要新的资源授权，请按当前范围重新发起。' },
              approvalCancelled: false
            };
          if (outcome === 'allowed-by-policy') {
            if (rechecked)
              return {
                decision: { kind: 'deny', reason: '当前授权与已保存的决定不匹配。' },
                approvalCancelled: false
              };
            return this.serviceAsk(exec, current, true, true, withdrawn);
          }
        }
        if (
          (current?.kind === 'allow' || current?.kind === 'ask') &&
          current.approvalRevision !== undefined
        )
          this.requiresDispatchRecheck.add(exec);
        return { decision: { kind: 'allow' }, approvalCancelled: false };
      }
      case 'rejected':
        return {
          decision: {
            kind: 'deny',
            reason: `工具“${exec.name}”未获批准，本次未执行。请保留已完成的工作，勿重复申请或绕过审批。`,
            info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_REJECTED' }
          },
          approvalCancelled: false
        };
      case 'expired':
        return {
          decision: {
            kind: 'deny',
            reason: `工具“${exec.name}”的审批等待已超时，操作未执行。用户没有拒绝此操作；继续执行需要重新申请审批。`,
            info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_EXPIRED' }
          },
          approvalCancelled: false
        };
      case 'cancelled':
        return {
          decision: { kind: 'deny', reason: `approval for tool "${exec.name}" was cancelled` },
          approvalCancelled: true
        };
      case 'unavailable':
        return {
          decision: {
            kind: 'deny',
            reason: `tool "${exec.name}" requires approval, but no approval channel is available`
          },
          approvalCancelled: false
        };
      default:
        return assertNever(outcome, 'ApprovalOutcome');
    }
  }

  /**
   * Run the `tools/post-execute` waterfall over a dispatched `result` and apply
   * its {@link PostToolDecision}: `accept` keeps the call successful (replacing
   * `content` when given), `block` turns it into an `isError` whose content is
   * the corrective `feedback`. Either decision may attach `additionalContexts`,
   * which are ferried on the returned result for the loop's active-batch FIFO.
   * Context deferred by the tool body survives an accepted result but is
   * discarded when the outer call is blocked; a block exposes only context the
   * blocking decision explicitly supplied.
   * Runs inside `execute`'s outer try/catch (a throwing listener → isError).
   */
  private async postExecute(
    exec: ToolRunContext,
    result: ToolExecutionResult
  ): Promise<ToolExecutionResult> {
    const decision = await this.ctx.waterfall(
      scopeTarget(this, exec.agent),
      'tools/post-execute',
      exec,
      result,
      () => Promise.resolve({ kind: 'accept' } as PostToolDecision)
    );
    const decisionContexts = decision.additionalContexts ?? [];
    if (decision.kind === 'block') {
      const message = failureMessageFromContent(decision.feedback);
      return this.markCanonical(exec, {
        content: decision.feedback,
        isError: true,
        error: { message },
        ...(decisionContexts.length > 0 ? { additionalContexts: decisionContexts } : {})
      });
    }
    if (Object.hasOwn(decision, 'content') && Object.hasOwn(decision, 'value'))
      throw new TypeError(
        'tools/post-execute accept decision cannot replace both value and content'
      );
    const additionalContexts = [...(result.additionalContexts ?? []), ...decisionContexts];
    if (Object.hasOwn(decision, 'value')) {
      if (result.isError)
        throw new TypeError('tools/post-execute cannot replace the value of a failed result');
      const tool = this.resolveFor(exec);
      if (tool === undefined) throw new ToolNotFoundError(exec.name);
      const replaced = this.createSuccessResult(exec, tool, decision.value, result.verification);
      return this.markCanonical(exec, {
        ...replaced,
        ...(additionalContexts.length > 0 ? { additionalContexts } : {})
      });
    }
    return this.markCanonical(exec, {
      ...result,
      ...(decision.content !== undefined ? { content: decision.content } : {}),
      ...(additionalContexts.length > 0 ? { additionalContexts } : {})
    } as ToolExecutionResult);
  }

  /** Registry-normalized results and the exact dispatch that validated each value. */
  private readonly canonicalResults = new WeakMap<ToolExecutionResult, symbol>();

  /** Mark one registry-normalized result as canonical only for its owning dispatch. */
  private markCanonical(exec: ToolRunContext, result: ToolExecutionResult): ToolExecutionResult {
    this.canonicalResults.set(result, exec.token);
    return result;
  }

  /**
   * Settle a body that returned. Reporting a write as failed because its result
   * is malformed would invite a second write, so only a read may fail here.
   */
  private createSuccessResult(
    exec: ToolRunContext,
    tool: ToolDefinition,
    candidate: unknown,
    known?: ToolVerification
  ): ToolExecutionSuccess {
    if (known && known.outcome !== 'verified')
      return this.createUnprovenResult(exec, tool, candidate, known);
    let result: ToolExecutionSuccess;
    try {
      result = this.createValidResult(exec, tool, candidate);
    } catch (error) {
      if (!(error instanceof ToolOutputError) || tool.sideEffect === 'none') throw error;
      return this.createUnprovenResult(exec, tool, candidate, {
        outcome: 'unknown',
        problems: violationSummary(error.violations)
      });
    }
    const verification = compareReadBack(
      tool.output.verify,
      exec.arguments,
      result.value,
      this.requestedArguments.get(exec.token)
    );
    if (!verification) return result;
    if (verification.outcome !== 'verified')
      return this.createUnprovenResult(exec, tool, candidate, verification);
    return this.markCanonical(exec, { ...result, verification }) as ToolExecutionSuccess;
  }

  private createUnprovenResult(
    exec: ToolRunContext,
    tool: ToolDefinition,
    candidate: unknown,
    verification: Exclude<ToolVerification, { outcome: 'verified' }>
  ): ToolExecutionSuccess {
    let value: JsonValue = null;
    let text = '';
    try {
      value = snapshotToolValue(tool.name, candidate);
      text = JSON.stringify(value);
    } catch {
      // The problems already say that nothing usable came back.
    }
    const fields = Object.entries(tool.output.verify ?? {}).flatMap(([argument, field]) =>
      comparedPaths(exec.arguments, argument, field).some(
        ([asked]) => valueAt(exec.arguments, asked) !== undefined
      )
        ? [field]
        : []
    );
    const problems = verification.problems.join('; ');
    return this.markCanonical(
      exec,
      this.materializeFinalResult({
        isError: false,
        value: deepFreeze(value),
        content: [
          {
            type: 'text',
            text:
              verification.outcome === 'incomplete'
                ? `The operation ran, but reading it back does not show what was asked. Do not run it again as is. Report the difference, or correct only what is missing. Differences: ${problems}`
                : `The operation ran, but its effect is not verified. Do not run it again. Read the current state${fields.length ? ` and compare ${fields.join(', ')}` : ''} before reporting the outcome. Problems: ${problems}`
          },
          ...(text ? [{ type: 'text' as const, text }] : [])
        ],
        verification,
        ...(this.concludingExecutions.has(exec) ? { concludesTurn: true } : {})
      })
    ) as ToolExecutionSuccess;
  }

  /** Snapshot, validate, render, and optionally project one successful body value. */
  private createValidResult(
    exec: ToolRunContext,
    tool: ToolDefinition,
    candidate: unknown
  ): ToolExecutionSuccess {
    const detached = snapshotToolValue(tool.name, candidate);
    const violations = validateJsonSchemaValue(tool.output.schema, detached, 'value');
    if (violations.length > 0) throw new ToolOutputError(tool.name, violations);
    const value = deepFreeze(detached);
    let rendered: ContentBlock[];
    try {
      rendered = tool.output.render(exec.arguments, value);
    } catch (error) {
      throw projectionError(tool.name, 'render', error);
    }
    const content = snapshotProjection(tool.name, 'render', rendered) as unknown as ContentBlock[];
    let meta: JsonValue | undefined;
    if (exec.parent === undefined && tool.output.presentationMeta !== undefined) {
      let projected: JsonValue;
      try {
        projected = tool.output.presentationMeta(exec.arguments, value);
      } catch (error) {
        throw projectionError(tool.name, 'presentationMeta', error);
      }
      meta = snapshotProjection(tool.name, 'presentationMeta', projected);
    }
    const observation =
      exec.parent === undefined && tool.sideEffect === 'none'
        ? tool.output.observation?.(exec.arguments, value)
        : undefined;
    const concludesTurn = this.concludingExecutions.has(exec);
    return this.markCanonical(
      exec,
      this.materializeFinalResult({
        isError: false,
        value,
        content,
        ...(observation ? { observation } : {}),
        ...(meta !== undefined ? { meta } : {}),
        ...(concludesTurn ? { concludesTurn: true } : {})
      })
    ) as ToolExecutionSuccess;
  }

  /** Normalize an around-dispatch wrapper's authored result through the owning output contract. */
  private normalizeDispatchResult(
    exec: ToolRunContext,
    result: ToolExecutionResult
  ): ToolExecutionResult {
    if (this.canonicalResults.get(result) === exec.token) return result;
    if (result.isError)
      return this.markCanonical(exec, {
        isError: true,
        error: result.error,
        content: result.content,
        ...(result.meta !== undefined ? { meta: result.meta } : {}),
        ...(result.additionalContexts !== undefined
          ? { additionalContexts: result.additionalContexts }
          : {})
      });
    const tool = this.resolveFor(exec);
    if (tool === undefined) throw new ToolNotFoundError(exec.name);
    const normalized = this.createSuccessResult(exec, tool, result.value, result.verification);
    return this.markCanonical(exec, {
      ...normalized,
      ...(result.additionalContexts !== undefined
        ? { additionalContexts: result.additionalContexts }
        : {})
    });
  }

  /** Materialize the authoritative commit outcome once, immediately before `tools/result`. */
  private materializeFinalResult(result: ToolExecutionResult): ToolExecutionResult {
    const presentation = {
      content: result.content,
      ...(result.meta !== undefined ? { meta: result.meta } : {}),
      ...(result.additionalContexts !== undefined
        ? { additionalContexts: result.additionalContexts }
        : {})
    };
    if (result.isError)
      return materializePresentation({
        isError: true,
        error: result.error,
        ...presentation
      }) as unknown as ToolExecutionFailure;
    return deepFreeze({
      ...(materializePresentation({
        isError: false,
        ...presentation,
        ...(result.observation ? { observation: result.observation } : {}),
        ...(result.concludesTurn === true ? { concludesTurn: true } : {}),
        ...(result.verification ? { verification: result.verification } : {})
      }) as JsonObject),
      value: result.value
    }) as ToolExecutionSuccess;
  }
}

export const valueAt = (root: unknown, path: string) =>
  path
    .split('.')
    .reduce<unknown>(
      (node, key) =>
        Array.isArray(node) ? node[Number(key)] : isPlainJsonRecord(node) ? node[key] : undefined,
      root
    );

function comparedPaths(args: unknown, argument: string, field: string): [string, string][] {
  const list = argument.split('.*')[0]!;
  if (list === argument) return [[argument, field]];
  const entries = valueAt(args, list);
  return Array.isArray(entries)
    ? entries.map((_, index) => [
        argument.replace('*', String(index)),
        field.replace('*', String(index))
      ])
    : [];
}

const zonedInstant = /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/;
/**
 * Zero for the same value, otherwise which one is larger, or nothing when they have no order.
 * The same moment is the same value, however its zone or precision is written.
 */
export function compareValues(a: unknown, b: unknown): number | undefined {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (
    typeof a === 'string' &&
    typeof b === 'string' &&
    zonedInstant.test(a) &&
    zonedInstant.test(b)
  )
    return Date.parse(a) - Date.parse(b);
  return deepEqualJson(a, b) ? 0 : undefined;
}

/** A declared verification needs evidence for the call and for each member of a batch. */
function compareReadBack(
  verify: ToolOutputDefinition['verify'],
  args: unknown,
  value: JsonValue,
  requested: unknown = args
): ToolVerification | undefined {
  if (!verify) return;
  const reported = readBackSchema.safeParse(isPlainJsonRecord(value) ? value.readBack : undefined);
  if (!reported.success)
    return { outcome: 'unknown', problems: ['The operation returned no valid read-back.'] };
  if (reported.data.failure !== undefined)
    return { outcome: 'unknown', problems: [reported.data.failure] };
  const problems = new Set<string>();
  const batches = new Map<string, Set<number>>();
  let compared = false;
  for (const [argument, field] of Object.entries(verify)) {
    const paths = comparedPaths(args, argument, field);
    let unchecked: Set<number> | undefined;
    if (argument.includes('.*') && paths.length) {
      const list = field.split('.*')[0]!;
      const entries = valueAt(value, list);
      if (!Array.isArray(entries) || entries.length !== paths.length)
        problems.add(`${list} must contain exactly ${paths.length} results`);
      unchecked = batches.get(list) ?? new Set(paths.keys());
      batches.set(list, unchecked);
    }
    for (const [index, [arg, path]] of paths.entries()) {
      const asked = valueAt(args, arg);
      if (asked === undefined) continue;
      compared = true;
      unchecked?.delete(index);
      const actual = valueAt(value, path);
      if (compareValues(asked, actual) !== 0)
        problems.add(
          // The owner can bind private constraints the model never supplied.
          compareValues(asked, valueAt(requested, arg)) === 0
            ? `${path} is ${JSON.stringify(actual) ?? 'missing'}, asked for ${JSON.stringify(asked)}`
            : `${path} differs from the prepared value`
        );
    }
  }
  for (const field of reported.data.unexpected) problems.add(`${field} is not as expected`);
  if (problems.size) return { outcome: 'incomplete', problems: [...problems] };
  if (!compared || [...batches.values()].some((rows) => rows.size))
    return {
      outcome: 'unknown',
      problems: ['No declared fields to compare for one or more changes.']
    };
  return { outcome: 'verified' };
}

/** One snapshotted definition-owned content finalizer. */
type Finalizer = (
  exec: Readonly<ToolExecution>,
  result: Readonly<ToolExecutionResult>
) => ContentBlock[] | undefined;

/** One snapshotted definition-owned content projector. */
type Projector = (
  exec: Readonly<ToolExecution>,
  result: Readonly<ToolExecutionResult>
) => ContentBlock[] | undefined;

/** Host-resolved facts of one managed tool call. A level is the policy owner's vocabulary. */
export interface ToolDecisionFacts {
  mode: ToolApprovalMode;
  revision: number;
  /** The host's own registration id; absent for a tool the host did not register under that name. */
  tool?: string | undefined;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
  risk: NonNullable<Extract<PreToolDecision, { kind: 'ask' }>['operationRisk']>;
  authorization: { kind: 'granted' } | { kind: 'missing' | 'denied'; reason: string };
  delegationKey?: string;
  mandatoryReason?: string | undefined;
  sessionOwned?: boolean;
  taskCoversOperation?: boolean;
  review?: () => Promise<{ choice: 'allow' | 'ask' | 'deny'; reason: string } | undefined>;
}

/** Why a verdict came out the way it did. */
export type ToolDecisionRule =
  'authority' | 'delegation' | 'mandatory' | 'session-owned' | 'task-grant' | 'mode' | 'review';

export interface ToolDecisionVerdict {
  rule: ToolDecisionRule;
  decision: PreToolDecision;
}

/**
 * The only source of a managed tool call's verdict. A host composes a permission
 * policy and gathers the facts; no host library owns a decision, and a host that
 * composes none can neither allow nor ask.
 */
export interface ToolDecisionPolicy {
  decide(facts: ToolDecisionFacts): Promise<ToolDecisionVerdict>;
}

export interface ApprovalService {
  authorizeDeclared?(
    execution: Readonly<ToolExecution>
  ): Promise<ToolRunContext['requestResource']>;
  /** Dispatch requires a host policy check, including after a human grants approval. */
  check?(
    execution: Readonly<ToolExecution>,
    facts: ReturnType<ToolRuntime['dispatchFacts']>,
    mandatoryReason?: string
  ): Promise<PreToolDecision>;
  request(input: {
    readonly agent: Agent;
    readonly toolName: string;
    readonly callId: ToolCallId;
    readonly reason?: string;
    readonly policyRevision?: number;
    readonly policySideEffect?: 'none' | 'idempotent' | 'external-unknown';
    readonly recheck?: () => Promise<PreToolDecision | undefined>;
    readonly delegationKey?: string;
    readonly approvalReason?:
      'delegation-required' | 'operation-confirmation' | 'mandatory-confirmation';
    readonly displayReason?: { readonly en: string; readonly [locale: string]: string };
    /**
     * The call's losslessly-serializable parsed arguments: an
     * approval surface must show the human WHAT is being approved. Optional
     * so non-KeeCo composers of the seam keep the historical shape.
     */
    readonly arguments?: unknown;
    readonly signal: AbortSignal;
  }): Promise<ApprovalOutcome>;
}

export function toolInputChanged() {
  return {
    kind: 'deny' as const,
    reason: '用户已补充要求，本次操作未执行。请先核对新要求，再决定是否发起新的调用。',
    info: { name: 'ToolInputChanged', code: 'TOOL_INPUT_CHANGED' }
  };
}

export type ApprovalOutcome =
  | 'input-changed'
  | 'allowed-by-policy'
  | 'allowed-once'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'unavailable';

/** Mint a same-process correlation token whose identity is its value. */
function createExecutionToken(): ToolExecutionToken {
  return Symbol('keeco.tool.execution') as ToolExecutionToken;
}

function toolDenialResult(message: string, info?: ToolErrorInfo): ToolExecutionFailure {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: { message, ...(info ? { info } : {}) }
  };
}

function toolErrorResult(error: unknown): ToolExecutionFailure {
  const info = errorInfo(error);
  const message = errorMessage(error);
  const content = error && typeof error === 'object' ? failureContent.get(error) : undefined;
  return {
    content: content ?? [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: {
      message,
      ...(info ? { info } : {})
    }
  };
}

/** Read live abort state across an await without treating it as synchronously immutable. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Fuse caller and wrapper cancellation without nesting `AbortSignal.any`.
 * Keeping the relay dispatch-scoped also removes listeners when work settles.
 */
function fuseToolSignals(
  caller: AbortSignal,
  wrapper: AbortSignal
): {
  signal: AbortSignal;
  dispose(): void;
} {
  if (caller === wrapper)
    return {
      signal: caller,
      dispose() {}
    };
  const controller = new AbortController();
  let listening = false;
  const dispose = (): void => {
    if (!listening) return;
    listening = false;
    caller.removeEventListener('abort', abortFromCaller);
    wrapper.removeEventListener('abort', abortFromWrapper);
  };
  const abortFrom = (source: AbortSignal): void => {
    const reason = source.reason;
    controller.abort(reason);
    dispose();
  };
  const abortFromCaller = (): void => {
    abortFrom(caller);
  };
  const abortFromWrapper = (): void => {
    abortFrom(wrapper);
  };
  if (wrapper.aborted) abortFromWrapper();
  else if (caller.aborted) abortFromCaller();
  else {
    listening = true;
    caller.addEventListener('abort', abortFromCaller, { once: true });
    wrapper.addEventListener('abort', abortFromWrapper, { once: true });
  }
  return {
    signal: controller.signal,
    dispose
  };
}

/** Canonical result when cancellation supersedes success after body invocation. */
function toolAbortedResult(prior?: ToolExecutionResult): ToolExecutionFailure {
  const additionalContexts = prior?.additionalContexts ?? [];
  return {
    content: [{ type: 'text', text: 'Error: tool call aborted' }],
    isError: true,
    error: {
      message: 'tool call aborted',
      info: {
        name: 'AbortError',
        code: TOOL_ABORTED
      }
    },
    ...(additionalContexts.length > 0 ? { additionalContexts } : {})
  };
}

/** Canonical result when cancellation prevents tool body invocation. */
function toolAbortedBeforeDispatchResult(
  prior?: ToolExecutionResult,
  message = 'tool call aborted before dispatch'
): ToolExecutionFailure {
  const additionalContexts = prior?.additionalContexts ?? [];
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: {
      message,
      info: {
        name: 'AbortError',
        code: TOOL_ABORTED_BEFORE_DISPATCH
      }
    },
    ...(additionalContexts.length > 0 ? { additionalContexts } : {})
  };
}

// ---------------------------------------------------------------------------
// Typed tool helper
// ---------------------------------------------------------------------------

/** Flatten an intersection into one object type for readable hovers. */
type Simplify<T> = {
  [K in keyof T]: T[K];
} & {};

/** String keys of one property map; runtime compilation rejects symbol keys. */
type StringKeyOf<S> = Extract<keyof S, string>;

/** Keys of a property map marked `required: true`. */
type RequiredKeys<S> = {
  [K in StringKeyOf<S>]: S[K] extends { required: true } ? K : never;
}[StringKeyOf<S>];

/** Infer the declared value of one parameter property without key optionality. */
type InferProperty<P, Depth extends unknown[]> = InferValueAt<P, Depth>;

/** Infer an implicit property map into required and optional object keys. */
type InferProperties<S, Depth extends unknown[]> = Simplify<
  {
    [K in RequiredKeys<S>]: InferProperty<S[K], Depth>;
  } & {
    [K in Exclude<StringKeyOf<S>, RequiredKeys<S>>]?: InferProperty<S[K], Depth>;
  }
>;

/** Infer an explicit object node, including its declared openness. */
type InferObject<S extends { additionalProperties: boolean }, Depth extends unknown[]> = S extends {
  properties: infer P;
}
  ? S['additionalProperties'] extends true
    ? InferProperties<P, Depth> & Record<string, JsonValue>
    : InferProperties<P, Depth>
  : S['additionalProperties'] extends true
    ? Record<string, JsonValue>
    : Record<string, never>;

/** Infer a scalar node's literal constraint before its broad primitive type. */
type InferScalar<S, Fallback> = S extends { const: infer C }
  ? C
  : S extends { enum: readonly (infer E)[] }
    ? E
    : Fallback;

/** Add one schema-container level to bounded compile-time inference. */
type NextInferenceDepth<Depth extends unknown[]> = [unknown, ...Depth];

/** Infer one node without recursively checking it against the full author union. */
type InferValueAt<S, Depth extends unknown[]> = Depth['length'] extends 16
  ? JsonValue
  : S extends { type: 'string' }
    ? InferScalar<S, string>
    : S extends { type: 'number' | 'integer' }
      ? InferScalar<S, number>
      : S extends { type: 'boolean' }
        ? InferScalar<S, boolean>
        : S extends { type: 'null' }
          ? null
          : S extends { type: 'array' }
            ? S extends { items: infer I }
              ? InferValueAt<I, NextInferenceDepth<Depth>>[]
              : JsonValue[]
            : S extends { type: 'object'; additionalProperties: boolean }
              ? InferObject<S, NextInferenceDepth<Depth>>
              : S extends { type: 'json' }
                ? JsonValue
                : S extends { oneOf: readonly unknown[] }
                  ? InferValueAt<S['oneOf'][number], NextInferenceDepth<Depth>>
                  : never;

/**
 * Infer the TypeScript value accepted by an author-facing value schema. Exact
 * inference is bounded to 16 container levels, then falls back to `JsonValue`.
 */
export type InferValue<S> = InferValueAt<S, []>;

/** Infer the TypeScript argument object for an implicit parameter schema. */
export type InferArgs<S> = InferProperties<S, []>;

/** Options for {@link defineTool}. */
export interface DefineToolOptions<S extends ParameterSchemaSpec, O extends ValueSchemaSpec> {
  readonly sideEffect?: ToolDefinition['sideEffect'];
  readonly permissions?: ToolDefinition['permissions'];
  /** Tool name (must be unique). */
  readonly name: string;
  /** Human-readable description sent to the model. */
  readonly description: string;
  /** Per-property parameter schema compiled to an implicit open object root. */
  readonly parameters: S;
  /** Canonical output schema plus pure Native and presentation projections. */
  readonly output: {
    /** Schema enforced against every successful body or policy-replaced value. */
    readonly schema: O;
    /** Pure Native/model rendering of one validated canonical value. */
    render(args: InferArgs<S>, value: InferValue<NoInfer<O>>): ContentBlock[];
    /** Pure replayable presentation metadata for direct top-level calls. */
    presentationMeta?(args: InferArgs<S>, value: InferValue<NoInfer<O>>): JsonValue;
  };
  /** Requests deferred loading of the tool definition; see `ToolSchema.deferLoading`. */
  readonly deferLoading?: true;
  /** Optional positive cooperative timeout budget in milliseconds. */
  readonly timeoutMs?: number;
  /**
   * Pure classifier for sibling overlap.
   * @param args - typed validated arguments.
   * @returns Whether the call may join a parallel group.
   */
  isConcurrencySafe?(args: InferArgs<S>): boolean;
  /**
   * Execute the tool after argument validation.
   * @param args - typed validated arguments.
   * @param exec - execution identity, caller, cancellation, and nesting data.
   * @returns The canonical value declared by `output.schema`.
   */
  execute(args: InferArgs<S>, exec: ToolRunContext): Promise<InferValue<NoInfer<O>>>;
  /**
   * Install execution-prepared content before result policies.
   * @param exec - immutable execution identity and arguments.
   * @param result - normalized outcome entering post-execute.
   * @returns replacement content, or undefined to preserve it.
   */
  projectContent?(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>
  ): ContentBlock[] | undefined;
  /**
   * Optional last-mile content transform for every normalized outcome. Unlike
   * `execute`, arguments remain `unknown` because invalid-input failures also
   * reach this callback. See {@link ToolDefinition.finalizeContent}.
   * @param exec - immutable execution identity and arguments.
   * @param result - complete normalized outcome before materialization.
   * @returns replacement content, or `undefined` to preserve it.
   */
  finalizeContent?(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>
  ): ContentBlock[] | undefined;
  /**
   * Pure pending-state presenter.
   * @param args - typed validated arguments.
   * @returns Tool-owned render intent, or `undefined` for the generic card.
   */
  presentCall?(args: InferArgs<S>): ToolCallView | undefined;
  /**
   * Pure completed-state presenter.
   * @param args - typed validated arguments.
   * @param result - final model-facing tool result.
   * @returns Tool-owned render intent, or `undefined` for the generic card.
   */
  presentResult?(args: InferArgs<S>, result: ToolResult): ToolResultView | undefined;
}

/**
 * Call a generic user callback without relating its own parameter spellings
 * to themselves: the `InferArgs<S>`-derived conditional types re-expand past
 * the recursion budget when compared with themselves (TS2321), while this
 * unknown-parametered view preserves the call shape and return type exactly.
 * Identity at runtime.
 */
function relaxed<C extends (...args: never[]) => unknown>(
  callback: C
): (...args: unknown[]) => ReturnType<C> {
  return callback as unknown as (...args: unknown[]) => ReturnType<C>;
}

/**
 * Define a first-party tool with inferred arguments and strict execution
 * validation. Replay-only presenters validate softly and fall back to generic
 * rendering for obsolete logged arguments.
 * @param options - typed definition and optional finalizer and presenters.
 * @returns A registry-ready definition.
 */
export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(
  options: DefineToolOptions<S, O>
): ToolDefinition {
  const userExecute = options.execute;
  const userFinalizeContent = options.finalizeContent;
  const userProjectContent = options.projectContent;
  const userRender = options.output.render;
  const userPresentationMeta = options.output.presentationMeta;
  const userPresentCall = options.presentCall;
  const userPresentResult = options.presentResult;
  const userIsConcurrencySafe = options.isConcurrencySafe;
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  )
    throw new Error(`defineTool(${options.name}): timeoutMs must be a positive finite number`);
  const parameters = parameterSchemaSpecToJsonSchema(options.parameters);
  const outputSchema = valueSchemaSpecToJsonSchema(options.output.schema);
  const validate = (args: unknown): string[] => validateJsonSchemaValue(parameters, args, '');
  const tool: ToolDefinition = {
    name: options.name,
    description: options.description,
    // ParameterJsonSchema is an interface (no implicit string index), while
    // ToolSchema declares the raw Record<string, unknown> wire shape.
    parameters: parameters as unknown as Record<string, unknown>,
    output: {
      schema: outputSchema,
      render(args: unknown, value: JsonValue): ContentBlock[] {
        return relaxed(userRender)(args as InferArgs<S>, value as InferValue<O>);
      },
      ...(userPresentationMeta !== undefined
        ? {
            presentationMeta(args: unknown, value: JsonValue): JsonValue {
              return relaxed(userPresentationMeta)(args as InferArgs<S>, value as InferValue<O>);
            }
          }
        : {})
    },
    ...(options.sideEffect !== undefined ? { sideEffect: options.sideEffect } : {}),
    ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
    ...(options.deferLoading === true ? { deferLoading: options.deferLoading } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      return relaxed(userExecute)(args as InferArgs<S>, exec);
    }
  };
  if (userProjectContent)
    tool.projectContent = (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) =>
      userProjectContent(exec, result);
  if (userFinalizeContent)
    tool.finalizeContent = (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) =>
      userFinalizeContent(exec, result);
  if (userPresentCall)
    tool.presentCall = (args: unknown): ToolCallView | undefined => {
      const coerced = coerceJsonSchemaValue(parameters, args);
      if (validate(coerced).length > 0) return undefined;
      return relaxed(userPresentCall)(coerced as InferArgs<S>);
    };
  if (userPresentResult)
    tool.presentResult = (args: unknown, result: ToolResult): ToolResultView | undefined => {
      const coerced = coerceJsonSchemaValue(parameters, args);
      if (validate(coerced).length > 0) return undefined;
      return relaxed(userPresentResult)(coerced as InferArgs<S>, result);
    };
  if (userIsConcurrencySafe)
    tool.isConcurrencySafe = (args: unknown): boolean => {
      const coerced = coerceJsonSchemaValue(parameters, args);
      if (validate(coerced).length > 0) return false;
      return relaxed(userIsConcurrencySafe)(coerced as InferArgs<S>);
    };
  return tool;
}

const CONTENT_VALUE_SCHEMA: ValueSchemaSpec = { type: 'array', items: { type: 'json' } };

/**
 * Define a test fixture that deliberately uses its content blocks as the
 * canonical JSON value. Product tools must declare domain-owned DTOs instead.
 * @param options - ordinary fixture fields plus a content-producing body.
 * @returns a registry-ready tool with an explicit JSON-array output contract.
 * @internal
 */
export function defineContentToolFixture<const S extends ParameterSchemaSpec>(
  options: DefineToolOptions<S, typeof CONTENT_VALUE_SCHEMA> & {
    readonly execute: (args: InferArgs<S>, exec: ToolRunContext) => Promise<ContentBlock[]>;
  }
): ToolDefinition {
  // oxlint-disable-next-line typescript/unbound-method
  const execute = options.execute;
  // Threading the literal `S` through the spread plus these output/execute
  // overrides exceeds the compiler's type-recursion budget when inferred
  // against defineTool's generic parameter (TS2698-class stack depth).
  // ParameterSchemaSpec is the declared ceiling for S; the overrides below
  // carry all fixture behavior, so one contained cast (plus explicit type
  // arguments, skipping the inference pass) crosses the boundary.
  return defineTool<ParameterSchemaSpec, ValueSchemaSpec>({
    ...options,
    output: {
      schema: CONTENT_VALUE_SCHEMA,
      render: (_args: unknown, value: JsonValue) => value as unknown as ContentBlock[]
    },
    async execute(args: InferArgs<S>, exec: ToolRunContext) {
      // Same self-comparison as defineTool's render: call the fixture body
      // through an unknown-parametered view of the same function.
      const typedExecute = execute as unknown as (
        callArgs: unknown,
        callExec: ToolRunContext
      ) => Promise<ContentBlock[]>;
      return await typedExecute(args, exec);
    }
  } as unknown as DefineToolOptions<ParameterSchemaSpec, typeof CONTENT_VALUE_SCHEMA>);
}

export default ToolRuntime;
