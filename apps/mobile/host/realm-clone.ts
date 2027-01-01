/** Pure bounded structured clone, also available on offline identity-only hosts. */
const MAX_CLONE_DEPTH = 128;
const MAX_CLONE_NODES = 200_000;
export function cloneRealmValue<T>(value: T): T {
  const clones = new Map<object, unknown>();
  let nodes = 0;
  const cloneValue = (value: unknown, depth: number): unknown => {
    if (value === null) return null;
    const type = typeof value;
    if (
      type === 'undefined' ||
      type === 'boolean' ||
      type === 'number' ||
      type === 'string' ||
      type === 'bigint'
    ) {
      return value;
    }
    if (type !== 'object') {
      throw new TypeError(`structuredClone: ${type} 不在可克隆范围内`);
    }
    if (depth > MAX_CLONE_DEPTH) {
      throw new TypeError('structuredClone: 值超出深度边界');
    }
    nodes += 1;
    if (nodes > MAX_CLONE_NODES) {
      throw new TypeError('structuredClone: 值超出节点边界');
    }
    const record = value as object;
    // Memoized BEFORE any recursion: repeated references AND cycle
    // back-edges resolve to the one clone of this object.
    const memo = clones.get(record);
    if (memo !== undefined) return memo;
    if (record instanceof Date) {
      const copy = new Date(record.getTime());
      clones.set(record, copy);
      return copy;
    }
    if (Array.isArray(record)) {
      const copy: unknown[] = new Array(record.length);
      clones.set(record, copy);
      for (const key of Object.keys(record)) {
        Object.defineProperty(copy, key, {
          value: cloneValue((record as unknown as Record<string, unknown>)[key], depth + 1),
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
      return copy;
    }
    if (record instanceof Map) {
      const copy = new Map();
      clones.set(record, copy);
      for (const [key, item] of record)
        copy.set(cloneValue(key, depth + 1), cloneValue(item, depth + 1));
      return copy;
    }
    if (record instanceof Set) {
      const copy = new Set();
      clones.set(record, copy);
      for (const item of record) copy.add(cloneValue(item, depth + 1));
      return copy;
    }
    if (record instanceof ArrayBuffer) {
      const copy = record.slice(0);
      clones.set(record, copy);
      return copy;
    }
    if (ArrayBuffer.isView(record)) {
      const buffer = cloneValue(record.buffer, depth + 1) as ArrayBuffer;
      const constructors = [
        Int8Array,
        Uint8Array,
        Uint8ClampedArray,
        Int16Array,
        Uint16Array,
        Int32Array,
        Uint32Array,
        Float32Array,
        Float64Array
      ];
      const Constructor = constructors.find((Type) => record instanceof Type);
      const copy =
        record instanceof DataView
          ? new DataView(buffer, record.byteOffset, record.byteLength)
          : Constructor
            ? new Constructor(
                buffer,
                record.byteOffset,
                record.byteLength / Constructor.BYTES_PER_ELEMENT
              )
            : typeof BigInt64Array !== 'undefined' && record instanceof BigInt64Array
              ? new BigInt64Array(buffer, record.byteOffset, record.length)
              : typeof BigUint64Array !== 'undefined' && record instanceof BigUint64Array
                ? new BigUint64Array(buffer, record.byteOffset, record.length)
                : (() => {
                    throw new TypeError('structuredClone: 不支持的视图');
                  })();
      clones.set(record, copy);
      return copy;
    }
    if (record instanceof RegExp) {
      const copy = new RegExp(record.source, record.flags);
      clones.set(record, copy);
      return copy;
    }
    if (Object.prototype.toString.call(record) !== '[object Object]') {
      throw new TypeError('structuredClone: 值不在可克隆范围内');
    }
    const source = record as Record<string, unknown>;
    const copy: Record<string, unknown> = Object.create(Object.prototype);
    clones.set(record, copy);
    for (const key of Object.keys(source)) {
      Object.defineProperty(copy, key, {
        value: cloneValue(source[key], depth + 1),
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
    return copy;
  };
  return cloneValue(value, 0) as T;
}
