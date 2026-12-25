import { Worker } from 'node:worker_threads';

const MAX_CALLS = 64;
const MAX_PARALLEL = 8;
const MAX_WORKERS = 4;
const CPU_MS = 2000;
const WALL_MS = 120_000;
/** One value handed into the script, and the value it returns. */
const MAX_VALUE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
let workers = 0;

export type ScriptCall = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal
) => Promise<unknown>;

const failures: Readonly<Record<string, string>> = {
  time: `脚本计算超过 ${CPU_MS / 1000} 秒，已停止。请减少循环或分批处理。`,
  'too-large': `脚本返回的内容超过 ${MAX_RESULT_BYTES / 1024} KB。请只返回需要的字段或行。`,
  unfinished: '脚本没有结束：它在等待一个不会完成的 Promise。'
};

/** Runs a script that has no files, network or process, and reaches the host only through `call`. */
export async function runScript(
  script: string,
  call: ScriptCall,
  signal: AbortSignal
): Promise<unknown> {
  signal.throwIfAborted();
  if (workers >= MAX_WORKERS) throw new Error('正在运行的脚本过多，请稍后重试，或直接调用工具。');
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(WALL_MS)]);
  const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
  const worker = new Worker(new URL(`./script-sandbox-worker.${extension}`, import.meta.url), {
    workerData: { script, cpuMs: CPU_MS, maxBytes: MAX_RESULT_BYTES, maxCalls: MAX_CALLS },
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 192 }
  });
  workers++;
  worker.once('exit', () => workers--);
  const running = new Set<Promise<void>>();
  const queue: (() => void)[] = [];
  let made = 0;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const answer = async (id: number, name: string, args: string) => {
        try {
          if (++made > MAX_CALLS) throw new Error(`一个脚本最多调用 ${MAX_CALLS} 次工具。`);
          if (running.size >= MAX_PARALLEL) await new Promise<void>((next) => queue.push(next));
          active.throwIfAborted();
          const work = call(name, JSON.parse(args) as Record<string, unknown>, active);
          const settled = work.then(
            () => undefined,
            () => undefined
          );
          running.add(settled);
          let json: string;
          try {
            json = JSON.stringify((await work) ?? null);
          } finally {
            running.delete(settled);
            queue.shift()?.();
          }
          if (Buffer.byteLength(json) > MAX_VALUE_BYTES)
            throw new Error(`${name} 的结果超过 4 MB，请缩小范围。`);
          worker.postMessage({ call: id, json });
        } catch (error) {
          if (!active.aborted)
            worker.postMessage({
              call: id,
              error: error instanceof Error ? error.message : String(error)
            });
        }
      };
      worker.on(
        'message',
        (message: {
          call?: number;
          name?: string;
          args?: string;
          json?: string;
          failed?: string;
          message?: string;
        }) => {
          if (message.call !== undefined)
            void answer(message.call, message.name ?? '', message.args ?? '{}');
          else if (message.json !== undefined) {
            try {
              resolve(JSON.parse(message.json));
            } catch {
              reject(new Error('脚本没有返回有效的 JSON。'));
            }
          } else
            reject(
              new Error(
                failures[message.failed ?? ''] ?? `脚本出错：${message.message ?? '未知原因'}`
              )
            );
        }
      );
      worker.once('error', () => reject(new Error('脚本运行环境不可用，请直接调用工具。')));
      worker.once('exit', () => reject(new Error('脚本运行环境已退出，请直接调用工具。')));
      active.addEventListener(
        'abort',
        () =>
          reject(
            signal.aborted
              ? signal.reason
              : new Error(`脚本运行超过 ${WALL_MS / 1000} 秒，已停止。请分成几次。`)
          ),
        { once: true }
      );
    });
  } finally {
    stop.abort();
    for (const next of queue) next();
    await worker.terminate();
    // Every call it started has its receipt before the script's own is written.
    await Promise.all(running);
  }
}
