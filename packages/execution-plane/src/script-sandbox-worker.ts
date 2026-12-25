import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { Intrinsics, JSException, QuickJS } from 'quickjs-wasi';

const { script, cpuMs, maxBytes, maxCalls } = workerData as {
  script: string;
  cpuMs: number;
  maxBytes: number;
  maxCalls: number;
};
const port = parentPort!;
const wasm = await WebAssembly.compile(
  await readFile(new URL('../quickjs.wasm', import.meta.resolve('quickjs-wasi')))
);

// Only time inside the script counts; waiting for a tool does not.
let spent = 0;
let entered = 0;
const inside = <T>(work: () => T): T => {
  entered = performance.now();
  try {
    return work();
  } finally {
    spent += performance.now() - entered;
    entered = 0;
  }
};
const used = () => spent + (entered ? performance.now() - entered : 0);

const vm = await QuickJS.create({
  wasm,
  intrinsics:
    Intrinsics.JSON |
    Intrinsics.REGEXP |
    Intrinsics.MAP_SET |
    Intrinsics.PROMISE |
    Intrinsics.DATE |
    Intrinsics.EVAL,
  memoryLimit: 96 * 1024 * 1024,
  interruptHandler: () => used() >= cpuMs,
  wasi: () => ({ fd_write: () => 8 })
});

const waiting = new Map<number, ReturnType<typeof vm.newPromise>>();
let calls = 0;
const request = vm.newFunction('request', (name, args) => {
  // Bound the queue before a burst of requests reaches the host.
  if (calls >= maxCalls) throw new Error(`一个脚本最多调用 ${maxCalls} 次工具。`);
  const tool = name!.toString();
  const json = args!.toString();
  if (tool.length > 256 || Buffer.byteLength(json) > maxBytes)
    throw new Error('工具名称或参数过长，请缩小范围。');
  const deferred = vm.newPromise();
  waiting.set(++calls, deferred);
  port.postMessage({ call: calls, name: tool, args: json });
  return deferred.handle;
});
const finish = vm.newFunction('finish', (failed, text) => {
  const value = text!.toString();
  const error = failed!.toNumber() === 1;
  if (Buffer.byteLength(value) > maxBytes) port.postMessage({ failed: 'too-large' });
  else port.postMessage(error ? { failed: 'script', message: value } : { json: value });
  return vm.undefined;
});

const stopped = (error: unknown) => {
  if (used() >= cpuMs) port.postMessage({ failed: 'time' });
  else
    port.postMessage({
      failed: 'script',
      message:
        error instanceof JSException ? `${error.name}: ${error.message}`.slice(0, 2048) : 'failed'
    });
};
const settle = () => {
  try {
    inside(() => vm.executePendingJobs());
    // Nothing is left that could still finish the script.
    if (used() >= cpuMs) port.postMessage({ failed: 'time' });
    else if (!waiting.size) port.postMessage({ failed: 'unfinished' });
  } catch (error) {
    stopped(error);
  }
};

port.on('message', ({ call, json, error }: { call: number; json?: string; error?: string }) => {
  const deferred = waiting.get(call);
  waiting.delete(call);
  try {
    if (error !== undefined) deferred?.reject(vm.newError(error));
    else deferred?.resolve(vm.newString(json!));
  } catch (failure) {
    return stopped(failure);
  }
  settle();
});

try {
  const start = vm.evalCode(`async (request, finish, source) => {
    const { parse, stringify } = JSON;
    const AsyncFunction = (async () => {}).constructor;
    const describe = String;
    delete globalThis.eval;
    globalThis.call = async (name, args = {}) => {
      if (typeof name !== 'string') throw new TypeError('call(name, args) needs a tool name');
      return parse(await request(name, stringify(args) ?? '{}'));
    };
    try {
      const main = new AsyncFunction("'use strict';\\n" + source);
      const value = await main();
      if (value === undefined) return finish(1, '没有返回内容，请用 return 返回需要的结果');
      finish(0, stringify(value) ?? 'null');
    } catch (error) {
      finish(1, describe((error && error.message && error.name + ': ' + error.message) || error));
    }
  }`);
  inside(() => vm.callFunction(start, vm.undefined, request, finish, vm.newString(script)));
  settle();
} catch (error) {
  stopped(error);
}
