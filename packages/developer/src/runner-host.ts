/**
 * The process that runs a capability's code. Its parent starts it with an empty environment and,
 * where the system has a sandbox, without network and without files beyond the package.
 * Requests arrive on stdin and answers leave on descriptor 3, so output of the code cannot pass
 * for an answer. The code can still forge its own answers: the parent validates every one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { format } from 'node:util';
import type { FromRunner, RunnerFailure, ToRunner } from './runner-protocol.js';

interface Scope {
  readonly id: string;
  readonly stop: AbortController;
}
type Handler = (input: unknown, call: unknown) => unknown;

const scopes = new AsyncLocalStorage<Scope>();
const active = new Map<string, Scope>();
const handlers = new Map<string, Handler>();
const requests = new Map<
  string,
  { resolve(value: Extract<ToRunner, { type: 'response' }>): void }
>();
let sequence = 0;

const wait = new Int32Array(new SharedArrayBuffer(4));
function send(message: FromRunner) {
  let rest = Buffer.from(`${JSON.stringify(message)}\n`);
  while (rest.length)
    try {
      rest = rest.subarray(writeSync(3, rest));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') process.exit(1);
      Atomics.wait(wait, 0, 0, 2);
    }
}
function failure(cause: unknown): RunnerFailure {
  if (!(cause instanceof Error)) return { message: format('%s', cause), stack: '' };
  const code = (cause as { code?: unknown }).code;
  return {
    message: cause.message || cause.name,
    stack: cause.stack ?? '',
    ...(typeof code === 'string' ? { code } : {}),
    ...(cause.cause === undefined ? {} : { cause: failure(cause.cause) })
  };
}

for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const)
  console[level] = (...values: unknown[]) => {
    const call = scopes.getStore()?.id;
    send({
      type: 'log',
      ...(call ? { call } : {}),
      level: level === 'log' ? 'info' : level,
      text: format(...values).slice(0, 16_384)
    });
  };

globalThis.fetch = async (input, init) => {
  const scope = scopes.getStore();
  if (!scope) throw new TypeError('fetch 只能在操作执行时使用。');
  const request = new Request(input, init);
  const body = Buffer.from(await request.arrayBuffer());
  const signal = AbortSignal.any([scope.stop.signal, request.signal]);
  signal.throwIfAborted();
  const id = String(++sequence);
  const answer = await new Promise<Extract<ToRunner, { type: 'response' }>>((resolve, reject) => {
    const stop = () => {
      requests.delete(id);
      reject(signal.reason as Error);
    };
    signal.addEventListener('abort', stop, { once: true });
    requests.set(id, {
      resolve(value) {
        signal.removeEventListener('abort', stop);
        resolve(value);
      }
    });
    send({
      type: 'fetch',
      id,
      call: scope.id,
      method: request.method,
      url: request.url,
      headers: [...request.headers],
      ...(body.length ? { body: body.toString('base64') } : {})
    });
  });
  if ('error' in answer) throw Object.assign(new TypeError(answer.error), { code: answer.code });
  const response = new Response(
    [204, 205, 304].includes(answer.status) ? null : Buffer.from(answer.body, 'base64'),
    { status: answer.status, headers: answer.headers }
  );
  Object.defineProperty(response, 'url', { value: answer.url });
  return response;
};

async function start({ entry, modules, capabilities }: Extract<ToRunner, { type: 'start' }>) {
  const { load } = (await import(entry)) as { load(name: string): Promise<{ default?: unknown }> };
  for (const module of modules) {
    const loaded = await load(module.name);
    const plugin = (loaded.default ?? loaded) as {
      kernel?: unknown;
      inject?: unknown;
      apply?: (ctx: unknown, config: unknown) => unknown;
    };
    if (plugin.kernel !== true || typeof plugin.apply !== 'function')
      throw new TypeError(
        `${module.name} 的默认导出需要是 { kernel: true, inject: ['tools'], apply(ctx) { … } }。`
      );
    const inject = Array.isArray(plugin.inject) ? plugin.inject.map(String) : [];
    const unavailable = inject.filter((name) => !capabilities.includes(name));
    if (unavailable.length) throw new Error(`当前还不能使用这些能力：${unavailable.join('、')}。`);
    const effect = (run: () => unknown) => {
      run();
      return () => {};
    };
    const tools = Object.freeze({
      bind(id: string, handler: Handler) {
        if (handlers.has(id)) throw new Error(`操作 ${id} 绑定了两次。`);
        handlers.set(id, handler);
        return () => handlers.delete(id);
      }
    });
    await plugin.apply(
      Object.freeze({ effect, ...(inject.includes('tools') ? { tools } : {}) }),
      module.config
    );
  }
  send({ type: 'ready', operations: [...handlers.keys()] });
}

async function run({ id, operation, input, call }: Extract<ToRunner, { type: 'call' }>) {
  const scope: Scope = { id, stop: new AbortController() };
  active.set(id, scope);
  try {
    const handler = handlers.get(operation);
    if (!handler) throw new Error(`代码里没有绑定操作 ${operation}。`);
    const value = await scopes.run(scope, () =>
      handler(
        input,
        Object.freeze({
          ...call,
          signal: scope.stop.signal,
          requestResource: async () => {
            throw new Error('这个操作没有声明外部账号权限。');
          }
        })
      )
    );
    send({ type: 'result', id, value: value === undefined ? null : value });
  } catch (cause) {
    send({ type: 'error', id, error: failure(cause) });
  } finally {
    active.delete(id);
  }
}

const crash = (cause: unknown) => {
  send({ type: 'crash', error: failure(cause) });
  process.exit(1);
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line) as ToRunner;
  if (message.type === 'start') start(message).catch(crash);
  else if (message.type === 'call') void run(message);
  else if (message.type === 'cancel')
    active.get(message.id)?.stop.abort(new DOMException('操作已取消。', 'AbortError'));
  else {
    requests.get(message.id)?.resolve(message);
    requests.delete(message.id);
  }
});
