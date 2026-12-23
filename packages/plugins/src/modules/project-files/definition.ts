import { Worker } from 'node:worker_threads';
import type { FileDefinitionQuery } from '../../libraries/workspace/files.js';

export interface DefinitionLocation {
  path: string;
  line: number;
  column: number;
  kind: string;
}

export type DefinitionResult = {
  status:
    'resolved' | 'declaration' | 'alias' | 'ambiguous' | 'limited' | 'unsupported' | 'unresolved';
  name?: string;
  locations?: DefinitionLocation[];
  via?: DefinitionLocation[];
  reason?: string;
};

export interface DefinitionJob {
  query: FileDefinitionQuery;
  files: string[];
  buffer: SharedArrayBuffer;
}

let active = 0;

export async function locateDefinition(
  query: FileDefinitionQuery,
  files: string[],
  maxBytes: number,
  read: (path: string) => Promise<Buffer>,
  signal: AbortSignal
): Promise<DefinitionResult> {
  signal.throwIfAborted();
  if (active >= 3) return { status: 'limited', reason: '当前定义查询较多，请稍后重试。' };
  // One synchronous compiler read at a time. Only the worker waits, and it never receives a disk path.
  const buffer = new SharedArrayBuffer(4 + maxBytes);
  const length = new Int32Array(buffer, 0, 1);
  const ext = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
  const worker = new Worker(new URL(`./definition-worker.${ext}`, import.meta.url), {
    workerData: { query, files, buffer } satisfies DefinitionJob,
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 192 }
  });
  active++;
  const listeners = new AbortController();
  let reading: Promise<void> | undefined;
  try {
    return await new Promise<DefinitionResult>((resolve, reject) => {
      const failed = () =>
        resolve({ status: 'limited', reason: '静态解析未完成，请按调用位置搜索原文。' });
      signal.addEventListener('abort', () => reject(signal.reason), { signal: listeners.signal });
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.on('message', (message: { read: string } | DefinitionResult) => {
        if (!('read' in message)) return resolve(message);
        reading = read(message.read)
          .then((bytes) => {
            new Uint8Array(buffer, 4).set(bytes);
            Atomics.store(length, 0, bytes.length);
            Atomics.notify(length, 0);
          })
          .catch(reject);
      });
    });
  } finally {
    listeners.abort();
    await Promise.all([worker.terminate(), reading]);
    active--;
  }
}
