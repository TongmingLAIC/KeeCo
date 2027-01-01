/**
 * JSON-domain deep equality (phase 5b, 2026-10-23; repaired R1/R1B rounds).
 *
 * A deliberately NARROW comparator: it accepts only values that JSON can
 * represent without loss and compares them with `util.isDeepStrictEqual`
 * semantics INSIDE that domain. Anything outside — `NaN`/`Infinity`,
 * `bigint`, `symbol`, `function`, `Date`, `RegExp`, `Map`/`Set`, typed
 * arrays, `ArrayBuffer`, class instances, sparse arrays, symbol-keyed or
 * accessor-bearing objects — makes the comparison THROW, because silently
 * approximating Node's comparator for those types is exactly how a homemade
 * polyfill lies. (`undefined` is the ONE non-JSON leaf tolerated, as a
 * symmetric leaf only: `undefined` vs `undefined` is true, `undefined` vs
 * anything else is false — the case fresh in-memory objects with optional
 * fields actually produce at these seams.)
 *
 * Result parity inside the domain (all pinned by tests against
 * `util.isDeepStrictEqual`):
 *  - primitives compare by `Object.is` (SameValue: `NaN` equals `NaN`,
 *    `+0` does not equal `-0`);
 *  - `null` never matches any object (and vice versa);
 *  - objects match only with the SAME prototype chain root — `Object.create(null)`
 *    and `{}` compare unequal, exactly like Node;
 *  - arrays compare by length, index elements AND own enumerable non-index
 *    keys (a custom enumerable key on an array is a difference). The
 *    intrinsic own NON-enumerable `length` property is handled explicitly
 *    and is not a domain violation;
 *  - plain objects compare by their full own enumerable string-key set,
 *    order-free; objects carrying symbol keys or non-enumerable/accessor
 *    own properties are OUT of domain, so no key is ever silently ignored;
 *  - recursion is depth- and node-count-BOUNDED: a cycle (or a pathologically
 *    deep value) throws instead of hanging or overflowing the stack.
 *
 * The portability seams in `@keeco/agent-runtime`, `@keeco/agent-protocol`,
 * `@keeco/session` and `@keeco/model-gateway` use this as their FALLBACK
 * deep-equal default (Node barrels install `node:util`'s exact implementation
 * first, so Node behavior — including values outside this domain — is
 * unchanged for barrel consumers).
 */

/** Beyond this nesting depth (or this many visited nodes) the value is out of
 * domain: cycles and unbounded structures throw instead of hanging. */
const MAX_DEPTH = 64;
const MAX_NODES = 65_536;

export class JsonDomainError extends Error {
  constructor(readonly detail: string) {
    super(`value is outside the JSON comparison domain: ${detail}`);
    this.name = 'JsonDomainError';
  }
}

interface Budget {
  nodes: number;
}

/** Largest canonical array index (2³²−2): "4294967295" is already a
 * NON-index property name (it would round to the `length` slot), so a key
 * this large is an attachment, not an element. */
const MAX_ARRAY_INDEX = 4_294_967_294;

/** Canonical array index key ("0", "1", …); every other string key is a
 * non-index attachment. */
function isArrayIndexKey(key: string): boolean {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(key)) return false;
  return Number(key) <= MAX_ARRAY_INDEX;
}

/**
 * Truthful property read for keys `Object.keys` just returned: the own
 * ENUMERABLE DATA descriptor `checkOwnProperties` already validated. No
 * index-signature casts on arrays, no `any`.
 */
function ownDataProperty(holder: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(holder, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

function assertInDomain(value: unknown, where: string, depth: number, budget: Budget): void {
  if (depth > MAX_DEPTH) {
    throw new JsonDomainError(`${where} exceeds the maximum depth ${MAX_DEPTH}`);
  }
  if (++budget.nodes > MAX_NODES) {
    throw new JsonDomainError(`${where} exceeds the maximum node count ${MAX_NODES}`);
  }
  if (value === null) return;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return;
  if (type === 'undefined') return; // tolerated symmetric leaf (see header)
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new JsonDomainError(`${where} is ${String(value)}`);
    }
    return;
  }
  if (type !== 'object') {
    throw new JsonDomainError(`${where} has type ${type}`);
  }
  if (Array.isArray(value)) {
    const array = value as unknown[];
    for (let index = 0; index < array.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(array, index)) {
        throw new JsonDomainError(`${where} 处的数组在索引 ${index} 存在空洞`);
      }
    }
    checkOwnProperties(array, where, { isArray: true });
    for (let index = 0; index < array.length; index += 1) {
      assertInDomain(array[index], `${where}[${index}]`, depth + 1, budget);
    }
    // Non-index enumerable attachments ("tag", "4294967295", …) are
    // validated like object values: an extra key Node's comparator would
    // see must never slip through unchecked. A canonical index key can
    // never appear here past `length` (defining one GROWS length, leaving
    // holes → out of domain), so the range check below is a defensive
    // invariant, not an expected case.
    for (const key of Object.keys(array)) {
      if (!isArrayIndexKey(key) || Number(key) >= array.length) {
        assertInDomain(ownDataProperty(array, key), `${where}.${key}`, depth + 1, budget);
      }
    }
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new JsonDomainError(`${where} has a non-plain prototype`);
  }
  const record = value as Record<string, unknown>;
  checkOwnProperties(record, where, { isArray: false });
  for (const key of Object.keys(record)) {
    assertInDomain(record[key], `${where}.${key}`, depth + 1, budget);
  }
}

/**
 * Every own property must be an ENUMERABLE DATA property with a string key:
 * symbol keys, getters/setters and non-enumerable attachments are out of
 * domain (the comparator must never silently skip a key it cannot see). The
 * ONE intrinsic exception is an array's own non-enumerable `length`.
 */
function checkOwnProperties(value: object, where: string, kind: { isArray: boolean }): void {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new JsonDomainError(`${where} carries a symbol-keyed property`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) continue;
    if (kind.isArray && key === 'length') continue; // intrinsic, not data
    if (!descriptor.enumerable) {
      throw new JsonDomainError(`${where}.${key} is not enumerable`);
    }
    if (!('value' in descriptor)) {
      throw new JsonDomainError(`${where}.${key} is an accessor property`);
    }
  }
}

export function jsonDomainDeepEqual(left: unknown, right: unknown): boolean {
  // Domain validation runs on BOTH operands first: an out-of-domain input is
  // a caller bug to surface, never something to approximate an answer for.
  assertInDomain(left, 'left', 0, { nodes: 0 });
  assertInDomain(right, 'right', 0, { nodes: 0 });
  return deepEqual(left, right, 1);
}

function deepEqual(left: unknown, right: unknown, depth: number): boolean {
  if (Object.is(left, right)) return true;
  // `undefined` is tolerated as a SYMMETRIC leaf only (optional fields on
  // fresh in-memory objects); it never equals any other value.
  if (left === undefined || right === undefined) return false;
  // null is typeof 'object' but matches nothing except itself (handled by
  // Object.is above) — never an array, never a plain object.
  if (left === null || right === null) return false;
  const type = typeof left;
  if (type !== typeof right) return false;
  if (type !== 'object') {
    // Primitives that are not Object.is-equal (two different strings, +0/-0).
    return false;
  }
  // Same prototype root REQUIRED: Object.create(null) ≠ {} under
  // isDeepStrictEqual, and cross-realm plain objects compare by prototype
  // identity here exactly the same way.
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  const leftArray = Array.isArray(left);
  if (leftArray !== Array.isArray(right)) return false;
  if (leftArray) {
    const a = left as unknown[];
    const b = right as unknown[];
    if (a.length !== b.length) return false;
    // Own enumerable keys INCLUDING non-index keys: a custom enumerable
    // property on an array is a real difference to Node's comparator.
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      // In-range index elements are compared by the loop below; non-index
      // attachments compare BY VALUE here, exactly like on plain objects —
      // nothing is skipped. (A canonical index key past `length` cannot
      // exist: defining one grows `length`, so the range check is purely
      // defensive.)
      if (!isArrayIndexKey(key) || Number(key) >= a.length) {
        if (!deepEqual(ownDataProperty(a, key), ownDataProperty(b, key), depth + 1)) {
          return false;
        }
      }
    }
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index], depth + 1)) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key], depth + 1)) return false;
  }
  return true;
}
