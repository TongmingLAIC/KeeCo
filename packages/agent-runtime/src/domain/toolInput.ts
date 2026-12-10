import type { DriverPendingTool } from './driver.js';

/**
 * Keys the runtime owns on a tool call's input. Model-emitted arguments may
 * never set them: toolCallId/round carry receipt-correlation metadata and
 * rawArguments/admission carry runtime-preserved payloads — all of which must
 * stay trusted. An argument object containing any of them is refused outright
 * instead of being merged (or silently overwriting the trusted value).
 */
export const RESERVED_TOOL_INPUT_KEYS = [
  'toolCallId',
  'name',
  'round',
  'rawArguments',
  'declaredNameArgument',
  'admission',
  // Dispatch-time trusted metadata: constructed by the service from the
  // claimed attempt after claimDispatch, overlaid onto every command, and
  // excluded from user arguments here so a model-emitted payload can never
  // forge a principal or binding digest.
  'invocation',
  'graphRequest'
] as const;

export interface ToolAdmissionError {
  code: 'invalid_tool_arguments' | 'reserved_tool_argument';
  message: string;
}

export interface PreparedToolInput {
  /** Ledger input for the tool call: trusted metadata plus, when valid, the user arguments. */
  input: Record<string, unknown>;
  /** Set when the model-emitted payload could not be admitted; dispatch refuses the call. */
  admission?: ToolAdmissionError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turns a model-emitted tool call into the persistent call input: trusted
 * correlation metadata first, the verbatim argument payload under
 * rawArguments (recoverable for replay and debugging, R06), and — only when
 * the payload parses to an object free of reserved keys — its parsed
 * properties for the executor. Invalid payloads become a recorded admission
 * error; they are never silently replaced with `{}`.
 */
export function prepareToolInput(
  tool: DriverPendingTool,
  round: number,
  inputSchema?: Record<string, unknown>
): PreparedToolInput {
  const input: Record<string, unknown> = {
    toolCallId: tool.toolCallId,
    name: tool.name,
    round,
    rawArguments: tool.arguments
  };
  let parsed: unknown;
  const refused = (error: ToolAdmissionError): PreparedToolInput => ({
    // The marker rides inside the persisted input so dispatch — the
    // enforcement point — sees it and refuses the call without executing.
    input: { ...input, admission: error },
    admission: error
  });
  try {
    parsed = JSON.parse(tool.arguments);
  } catch {
    return refused({
      code: 'invalid_tool_arguments',
      message: 'Tool arguments are not valid JSON'
    });
  }
  if (!isPlainObject(parsed)) {
    return refused({
      code: 'invalid_tool_arguments',
      message: 'Tool arguments must be a JSON object'
    });
  }
  const properties = inputSchema?.properties;
  const declaresName = isPlainObject(properties) && Object.hasOwn(properties, 'name');
  const reserved = RESERVED_TOOL_INPUT_KEYS.filter(
    (key) => Object.hasOwn(parsed, key) && !(key === 'name' && declaresName)
  );
  if (reserved.length > 0) {
    return refused({
      code: 'reserved_tool_argument',
      message: `Tool arguments may not set reserved key(s): ${reserved.join(', ')}`
    });
  }
  // The target's schema may declare a business name. Keep it separate from
  // the driver-owned capability name through admission, approval and replay.
  if (declaresName && Object.hasOwn(parsed, 'name')) {
    const { name, ...args } = parsed;
    return { input: { ...input, ...args, declaredNameArgument: name } };
  }
  return { input: { ...input, ...parsed } };
}

/**
 * The user-controlled portion of a tool call input: everything except the
 * runtime-owned reserved keys. Exact for calls written by the current code
 * (reserved keys are refused at creation); legacy rows still yield their
 * honest subset.
 */
export function toolUserArguments(input: Record<string, unknown>): Record<string, unknown> {
  const reserved = new Set<string>(RESERVED_TOOL_INPUT_KEYS);
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (reserved.has(key)) continue;
    args[key] = value;
  }
  if (Object.hasOwn(input, 'declaredNameArgument')) args.name = input.declaredNameArgument;
  return args;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'null':
      return value === null;
    default:
      // Unknown type keyword: nothing this validator enforces.
      return true;
  }
}

const RETRY_GUIDANCE = 'Supply correct parameters before retrying.';

function report(message: string): string {
  return message.includes(RETRY_GUIDANCE) ? message : `${message}. ${RETRY_GUIDANCE}`;
}

/**
 * Lossless argument coercion against the same schema dispatch validates.
 * Numeric and boolean strings become their schema types, and a JSON string
 * that parses as the declared array or object is unwrapped. A value that
 * does not convert is left unchanged so validation can name it.
 */
export function coerceToolArguments(
  schema: Record<string, unknown>,
  args: Record<string, unknown>
): Record<string, unknown> {
  const coerced = coerceNode(schema, args);
  return isPlainObject(coerced) ? coerced : args;
}

function coerceNode(schema: Record<string, unknown>, value: unknown): unknown {
  const expected = schema['type'];
  if (expected === 'object' && typeof value === 'string') {
    const parsed = parseContainer(value, 'object');
    if (parsed !== undefined) value = parsed;
  }
  if (expected === 'array' && typeof value === 'string') {
    const parsed = parseContainer(value, 'array');
    if (parsed !== undefined) value = parsed;
  } else if (
    expected === 'array' &&
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    typeof value !== 'string'
  ) {
    value = [value];
  }
  if (typeof value === 'string' && (expected === 'integer' || expected === 'number')) {
    const number = coerceNumber(value, expected === 'integer');
    if (number !== undefined) return number;
  }
  if (typeof value === 'string' && expected === 'boolean') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  if (expected === 'object' && isPlainObject(value)) return coerceObject(schema, value);
  if (expected === 'array' && Array.isArray(value)) {
    const items = schema['items'];
    if (!isPlainObject(items)) return value;
    let changed = false;
    const next = value.map((entry) => {
      const coerced = coerceNode(items, entry);
      if (coerced !== entry) changed = true;
      return coerced;
    });
    return changed ? next : value;
  }
  return value;
}

function coerceObject(
  schema: Record<string, unknown>,
  args: Record<string, unknown>
): Record<string, unknown> {
  const properties = schema['properties'];
  if (!isPlainObject(properties)) return args;
  let changed = false;
  const next: Record<string, unknown> = { ...args };
  for (const [key, constraint] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key) || !isPlainObject(constraint)) continue;
    const coerced = coerceNode(constraint, args[key]);
    if (coerced !== args[key]) {
      next[key] = coerced;
      changed = true;
    }
  }
  return changed ? next : args;
}

function coerceNumber(value: string, integerOnly: boolean): number | undefined {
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

function parseContainer(value: string, kind: 'array' | 'object'): unknown {
  const text = value.trim();
  if (kind === 'array' ? !text.startsWith('[') : !text.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (kind === 'array' && Array.isArray(parsed)) return parsed;
    if (kind === 'object' && isPlainObject(parsed)) return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * JSON Schema subset checked before a tool runs: required keys, property
 * types, nested objects and arrays, and `additionalProperties: false`.
 * Unknown keywords are ignored. Returns null when the arguments satisfy the
 * schema, or a path-qualified message the model can correct.
 */
export function validateToolArguments(
  schema: Record<string, unknown>,
  args: Record<string, unknown>
): string | null {
  return validateObject(schema, args, 'arguments');
}

function validateObject(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  path: string
): string | null {
  const required = schema['required'];
  if (Array.isArray(required)) {
    for (const key of required) {
      if (typeof key === 'string' && !Object.hasOwn(args, key))
        return report(`${path}.${key} is required`);
    }
  }
  const properties = isPlainObject(schema['properties']) ? schema['properties'] : undefined;
  if (schema['additionalProperties'] === false) {
    for (const key of Object.keys(args)) {
      if (!properties || !Object.hasOwn(properties, key))
        return report(`${path}.${key} is not an allowed property`);
    }
  }
  if (!properties) return null;
  for (const [key, constraint] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key) || !isPlainObject(constraint)) continue;
    const violation = validateChild(constraint, args[key], `${path}.${key}`);
    if (violation) return violation;
  }
  return null;
}

function validateChild(
  schema: Record<string, unknown>,
  value: unknown,
  path: string
): string | null {
  const expected = schema['type'];
  if (typeof expected === 'string' && !matchesJsonType(value, expected)) {
    return report(`${path} must be ${expected} (got ${jsonTypeOf(value)})`);
  }
  if (isPlainObject(value) && (expected === 'object' || isPlainObject(schema['properties']))) {
    return validateObject(schema, value, path);
  }
  if (Array.isArray(value) && isPlainObject(schema['items'])) {
    for (let index = 0; index < value.length; index += 1) {
      const violation = validateChild(schema['items'], value[index], `${path}[${index}]`);
      if (violation) return violation;
    }
  }
  return null;
}
