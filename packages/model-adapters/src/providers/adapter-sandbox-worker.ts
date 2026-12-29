import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { EvalFlags, Intrinsics, QuickJS } from 'quickjs-wasi';

const { source, maxBytes } = workerData as { source: string; maxBytes: number };
const wasm = await WebAssembly.compile(
  await readFile(new URL('../quickjs.wasm', import.meta.resolve('quickjs-wasi')))
);

// Capture the codecs before loading guest code. Reject values JSON.stringify would silently change.
const invoke = `(() => {
  const maxBytes = ${maxBytes};
  const {parse, stringify} = JSON;
  const {getPrototypeOf, getOwnPropertyDescriptor, hasOwn} = Object;
  const {ownKeys} = Reflect;
  const {isArray} = Array;
  const {isFinite} = Number;
  const object = Object.freeze(Object.prototype);
  const array = Object.freeze(Array.prototype);
  const callable = Function.prototype;
  const sourceOf = callable.call.bind(callable.toString);
  const isClass = RegExp.prototype.test.bind(/^class\\b/);
  delete Math.random;
  delete globalThis.eval;
  delete globalThis.queueMicrotask;
  // UTF-16 length is a lower bound on serialized UTF-8 bytes.
  let remaining;
  function countString(value) {
    remaining -= value.length;
    if (remaining < 0) throw 0;
  }
  function check(value, depth) {
    if (depth > 64) throw 0;
    if (typeof value === 'string') return countString(value);
    if (value === null || typeof value === 'boolean' || isFinite(value)) return;
    if (typeof value !== 'object') throw 0;
    const proto = getPrototypeOf(value);
    const list = isArray(value);
    if (list ? proto !== array : proto !== object && proto !== null) throw 0;
    const keys = ownKeys(value);
    if (list && keys.length !== value.length + 1) throw 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (list && key === 'length') continue;
      if (typeof key !== 'string' || (list && key !== '' + i)) throw 0;
      if (!list) countString(key);
      const entry = getOwnPropertyDescriptor(value, key);
      if (!entry.enumerable || !hasOwn(entry, 'value')) throw 0;
      check(entry.value, depth + 1);
    }
  }
  return (fn, json) => {
    if (typeof fn !== 'function' || getPrototypeOf(fn) !== callable || isClass(sourceOf(fn))) throw 0;
    if (json === undefined) return '{}';
    const value = fn(parse(json));
    if (value === null || typeof value !== 'object' || isArray(value)) throw 0;
    remaining = maxBytes;
    check(value, 0);
    const encoded = stringify(value);
    if (encoded.length > maxBytes) throw 0;
    return encoded;
  };
})()`;

parentPort!.on('message', async ({ phases, json }: { phases: string[]; json?: string }) => {
  const deadline = performance.now() + 500;
  const expired = () => performance.now() >= deadline;
  try {
    using vm = await QuickJS.create({
      wasm,
      intrinsics: Intrinsics.JSON | Intrinsics.EVAL | Intrinsics.REGEXP | Intrinsics.MAP_SET,
      memoryLimit: 96 * 1024 * 1024,
      interruptHandler: expired,
      timezoneOffset: 0,
      wasi: () => ({ fd_write: () => 8 })
    });
    using run = vm.evalCode(invoke);
    vm.evalCode(source, 'adapter.js', EvalFlags.STRICT).dispose();
    using input = json === undefined ? undefined : vm.newString(json);
    let encoded = '';
    for (const phase of phases) {
      if (!['request', 'response', 'event', 'poll', 'directory'].includes(phase)) throw Error();
      using fn = vm.evalCode(phase);
      using output = vm.callFunction(run, vm.undefined, fn, input ?? vm.undefined);
      encoded = output.toString();
    }
    if (expired() || Buffer.byteLength(encoded) > maxBytes) throw Error();
    parentPort!.postMessage({ json: encoded });
  } catch {
    parentPort!.postMessage({ timeout: expired() });
  }
});
