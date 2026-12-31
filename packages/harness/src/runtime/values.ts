/**
 * Duplicate-install-safe JSON, immutable-value, id-branding, and UUID helpers.
 *
 * Adopted from deepseek-harness `dsh-util-values`, `dsh-brand`, and
 * `dsh-util-crypto` (commit 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see
 * docs/runtime/upstream-lock.json). KeeCo owns these declarations; the semantics —
 * realm-agnostic lossless JSON validation, cycle-safe iterative walking,
 * AbortSignal-preserving deep freeze — are preserved exactly.
 *
 * This module is dependency-free support code for the runtime services. It
 * keeps no runtime identity or mutable state, so independently loaded copies
 * produce interchangeable values.
 */

/** Any losslessly JSON-serializable value. */
export type JsonValue = string | number | boolean | null | JsonArray | JsonObject;

/** A lossless JSON array. */
export type JsonArray = readonly JsonValue[];

/** A lossless JSON object record. */
export type JsonObject = { readonly [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Brand helpers (adopted from dsh-brand)
// ---------------------------------------------------------------------------

/**
 * Apply a compile-time string brand without changing the value.
 * @param value - string admitted by the domain that owns the target brand.
 * @returns the same string with the requested compile-time brand.
 */
export function brandString<T extends string>(value: string): T {
  return value as T;
}

/**
 * Apply a compile-time number brand without changing the value.
 * @param value - number admitted by the domain that owns the target brand.
 * @returns the same number with the requested compile-time brand.
 */
export function brandNumber<T extends number>(value: number): T {
  return value as T;
}

// ---------------------------------------------------------------------------
// UUID minting (adopted from dsh-util-crypto)
// ---------------------------------------------------------------------------

/**
 * Random v4 UUID, minted from `crypto.getRandomValues`.
 *
 * `crypto.randomUUID` is a secure-context Web API — unavailable on a plain
 * HTTP LAN address — while `getRandomValues` works in browsers, workers, and
 * Node ≥ 19. One implementation here keeps every runtime context working.
 * @returns the UUID string.
 */
export function randomUUID(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (byte, index) => {
    return (index === 6 ? (byte & 15) | 64 : index === 8 ? (byte & 63) | 128 : byte)
      .toString(16)
      .padStart(2, '0');
  }).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Unreachable-variant marking
// ---------------------------------------------------------------------------

/**
 * Mark an unreachable closed-union branch.
 * @param value - impossible value; an unhandled typed variant fails at the call site.
 * @param context - optional switch-site label included in the failure message.
 * @returns never; a runtime value that escaped its type always throws.
 */
export function assertNever(value: never, context?: string): never {
  const rendered = JSON.stringify(value) ?? String(value);
  throw new Error(`不可达分支${context ? `（位于 ${context}）` : ''}：${rendered}`);
}

// ---------------------------------------------------------------------------
// Lossless JSON (realm-agnostic, iterative)
// ---------------------------------------------------------------------------

/** Whether a realm-owned intrinsic prototype is backed by its native constructor. */
export function hasIntrinsicConstructor(prototype: object, name: string): boolean {
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  if (typeof constructor !== 'function') return false;
  // Same-realm intrinsics have authoritative identity on every supported engine.
  // JavaScriptCore and QuickJS format native function source differently from V8.
  const intrinsic = name === 'Object' ? Object : name === 'Array' ? Array : undefined;
  if (intrinsic && constructor === intrinsic && prototype === intrinsic.prototype) return true;
  try {
    return (
      constructor.name === name &&
      (constructor as { prototype?: object }).prototype === prototype &&
      new RegExp(
        `^function\\s+${name}\\s*\\(\\s*\\)\\s*\\{\\s*\\[native code\\]\\s*\\}$`,
        'u'
      ).test(Function.prototype.toString.call(constructor).trim())
    );
  } catch {
    return false;
  }
}

/** Whether a candidate is one realm's intrinsic `Object.prototype`. */
function isIntrinsicObjectPrototype(value: object): boolean {
  return Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object');
}

/** Whether an array uses one realm's intrinsic `Array.prototype`, not a subclass or forged prototype. */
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

/** Whether an object is a plain or null-prototype record from any JavaScript realm. */
function hasPlainObjectPrototype(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as unknown;
  return (
    prototype === null || (typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype))
  );
}

/** Return every JSON-visible object key, or reject own data JSON would discard. */
function enumerableStringKeys(value: object): string[] | undefined {
  const keys = Reflect.ownKeys(value);
  if (
    keys.some(
      (key) => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key)
    )
  )
    return undefined;
  return keys as string[];
}

/** One detachment target during a snapshot walk. */
type DetachDestination =
  | { readonly kind: 'root' }
  | { readonly kind: 'array'; readonly target: JsonArrayCarrier; readonly index: number }
  | { readonly kind: 'object'; readonly target: JsonObjectCarrier; readonly key: string };

type JsonArrayCarrier = unknown[];
type JsonObjectCarrier = Record<string, unknown>;

interface WalkTask {
  readonly kind: 'visit' | 'leave' | 'array-item' | 'object-property';
  readonly value?: unknown;
  readonly source?: object;
  readonly index?: number;
  readonly key?: string;
  readonly target?: JsonArrayCarrier | JsonObjectCarrier;
  readonly destination?: DetachDestination;
}

/** Validate lossless JSON iteratively, optionally materializing a detached snapshot. */
function walkJsonValue(value: unknown, detach: true): JsonValue | undefined;
function walkJsonValue(value: unknown, detach: false): boolean;
function walkJsonValue(value: unknown, detach: boolean): JsonValue | boolean | undefined {
  const ancestors = new Set<object>();
  let root: JsonValue | undefined;
  const assign = (destination: DetachDestination | undefined, item: unknown): void => {
    if (destination === undefined) return;
    if (destination.kind === 'root') root = item as JsonValue;
    else if (destination.kind === 'array') destination.target[destination.index] = item;
    else
      Object.defineProperty(destination.target, destination.key, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true
      });
  };
  const tasks: WalkTask[] = [
    {
      kind: 'visit',
      value,
      ...(detach ? { destination: { kind: 'root' } as DetachDestination } : {})
    }
  ];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === 'leave') {
      ancestors.delete(task.source as object);
      continue;
    }
    if (task.kind === 'array-item') {
      const source = task.source as JsonArrayCarrier;
      const index = task.index as number;
      const descriptor = Object.getOwnPropertyDescriptor(source, index);
      if (!descriptor || !('value' in descriptor)) return undefined;
      tasks.push({
        kind: 'visit',
        value: descriptor.value,
        ...(task.target === undefined
          ? {}
          : { destination: { kind: 'array', target: task.target as JsonArrayCarrier, index } })
      });
      continue;
    }
    if (task.kind === 'object-property') {
      const source = task.source as JsonObjectCarrier;
      const key = task.key as string;
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (!descriptor || !('value' in descriptor)) return undefined;
      tasks.push({
        kind: 'visit',
        value: descriptor.value,
        ...(task.target === undefined
          ? {}
          : { destination: { kind: 'object', target: task.target as JsonObjectCarrier, key } })
      });
      continue;
    }
    const current = task.value;
    if (current === null || typeof current === 'boolean' || typeof current === 'string') {
      assign(task.destination, current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) return undefined;
      assign(task.destination, current);
      continue;
    }
    if (typeof current !== 'object') return undefined;
    if (ancestors.has(current)) return undefined;
    if (Array.isArray(current)) {
      if (!hasPlainArrayPrototype(current)) return undefined;
      const length = current.length;
      if (Reflect.ownKeys(current).length !== length + 1) return undefined;
      const target = detach ? ([] as JsonArrayCarrier) : undefined;
      if (target !== undefined) assign(task.destination, target);
      ancestors.add(current);
      tasks.push({ kind: 'leave', source: current });
      for (let index = length - 1; index >= 0; index--) {
        tasks.push({
          kind: 'array-item',
          source: current,
          index,
          ...(target === undefined ? {} : { target })
        });
      }
      continue;
    }
    if (!hasPlainObjectPrototype(current)) return undefined;
    const keys = enumerableStringKeys(current);
    if (keys === undefined) return undefined;
    const target = detach ? ({} as JsonObjectCarrier) : undefined;
    if (target !== undefined) assign(task.destination, target);
    ancestors.add(current);
    tasks.push({ kind: 'leave', source: current });
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index];
      /* v8 ignore next -- the loop is bounded by the captured key count. */
      if (key === undefined) return undefined;
      tasks.push({
        kind: 'object-property',
        source: current,
        key,
        ...(target === undefined ? {} : { target })
      });
    }
  }
  return detach ? root : true;
}

/**
 * Validate and detach lossless JSON in one read per property.
 * @param value - candidate value to validate and detach.
 * @returns the detached snapshot, or `undefined` when the value is not losslessly JSON-serializable.
 */
export function snapshotJsonValue(value: unknown): JsonValue | undefined {
  return walkJsonValue(value, true);
}

/**
 * Test the same lossless JSON rules as {@link snapshotJsonValue} without detaching the value.
 * @param value - candidate value to test.
 * @returns whether the value survives a JSON round trip without loss.
 */
export function isJsonValue(value: unknown): boolean {
  return walkJsonValue(value, false) === true;
}

/**
 * Compare JSON-compatible values structurally.
 * @param a - one JSON-compatible value.
 * @param b - the other JSON-compatible value.
 * @returns whether both values contain the same JSON data.
 */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((entry, index) => deepEqualJson(entry, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => key in right && deepEqualJson(left[key], right[key]));
}

// ---------------------------------------------------------------------------
// Deep freeze (AbortSignal-aware)
// ---------------------------------------------------------------------------

/**
 * Deep-freeze an object graph in place while leaving live AbortSignal objects mutable.
 * @param value - value to freeze.
 * @returns the same value after every reachable enumerable child is frozen.
 */
export function deepFreeze<T>(value: T): T {
  const seen = new WeakSet<object>();
  const pending: (
    { kind: 'visit'; node: unknown } | { kind: 'property'; source: object; key: string }
  )[] = [{ kind: 'visit', node: value }];
  while (pending.length > 0) {
    const task = pending.pop();
    /* v8 ignore next -- the loop condition guarantees one pending task. */
    if (task === undefined) continue;
    if (task.kind === 'property') {
      pending.push({ kind: 'visit', node: (task.source as Record<string, unknown>)[task.key] });
      continue;
    }
    const node = task.node;
    if (node === null || typeof node !== 'object') continue;
    if (node instanceof AbortSignal) continue;
    if (seen.has(node)) continue;
    seen.add(node);
    Object.freeze(node);
    const keys = Object.keys(node);
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index];
      /* v8 ignore next -- the loop is bounded by the captured key count. */
      if (key === undefined) continue;
      pending.push({ kind: 'property', source: node, key });
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Weak-keyed value retention
// ---------------------------------------------------------------------------

/**
 * Weak-key lookup with a strongly retained iterable set of associated values.
 *
 * Each value must belong to only one key. The container performs no automatic
 * cleanup; owners delete associations or clear the container at lifecycle end.
 */
export class WeakMapWithValues<K extends object, V> {
  private keys = new WeakMap<K, V>();
  private valueSet = new Set<V>();
  /** Live strongly retained values in insertion order. */
  readonly values: Set<V> = this.valueSet;

  /**
   * Read the value associated with a key.
   * @param key - weakly held lookup key.
   * @returns the associated value, or absence.
   */
  get(key: K): V | undefined {
    return this.keys.get(key);
  }

  /**
   * Test whether a key has an association.
   * @param key - weakly held lookup key.
   * @returns whether the key is present.
   */
  has(key: K): boolean {
    return this.keys.has(key);
  }

  /**
   * Associate one key with one caller-unique value.
   * @param key - weakly held lookup key.
   * @param value - strongly retained value that belongs to no other key.
   * @returns this container.
   */
  set(key: K, value: V): this {
    if (this.keys.has(key)) {
      const previous = this.keys.get(key);
      if (previous === value) return this;
      this.valueSet.delete(previous as V);
    }
    this.keys.set(key, value);
    this.valueSet.add(value);
    return this;
  }

  /**
   * Remove one association and its strongly retained value.
   * @param key - weakly held lookup key.
   * @returns whether an association was removed.
   */
  delete(key: K): boolean {
    if (!this.keys.has(key)) return false;
    const value = this.keys.get(key) as V;
    const deleted = this.keys.delete(key);
    this.valueSet.delete(value);
    return deleted;
  }

  /** Remove every association and strongly retained value. */
  clear(): void {
    this.keys = new WeakMap();
    this.valueSet.clear();
  }
}
