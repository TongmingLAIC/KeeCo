import type { ModelServiceRegistration } from '@keeco/contracts/omniroute/model-service-setup';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { MODEL_ADAPTER_MAX_BYTES } from '@keeco/contracts/model-operation-schema';
import { modelAdapterSource } from '../model-services/compile.js';
import { ProviderHttpError } from './errors.js';

type Phase = 'request' | 'response' | 'event' | 'poll' | 'directory';
type Payload = Record<string, unknown>;
const MAX_WORKERS = 4;
let workers = 0;

function invalid() {
  return new ProviderHttpError('provider_invalid_response', 400, 'Model adapter failed');
}

function timeout() {
  return new ProviderHttpError('provider_timeout', 0, 'Model adapter timed out');
}

function unavailable() {
  return new ProviderHttpError(
    'provider_adapter_unavailable',
    503,
    'Model adapter sandbox unavailable'
  );
}

function startWorker(source: string) {
  if (workers >= MAX_WORKERS)
    throw new ProviderHttpError(
      'provider_adapter_busy',
      503,
      'Model adapter concurrency limit reached'
    );
  if (!source || source.length > 65536 || utf8ByteLength(source) > 65536 || source.includes('\0'))
    throw invalid();
  if (typeof process !== 'undefined' && process.versions?.node) {
    try {
      const { Worker } = process.getBuiltinModule('node:worker_threads');
      const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
      const entry = new URL(`./adapter-sandbox-worker.${extension}`, import.meta.url);
      const worker = new Worker(entry, {
        workerData: { source, maxBytes: MODEL_ADAPTER_MAX_BYTES },
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 192 }
      });
      workers++;
      worker.once('exit', () => workers--);
      return worker;
    } catch {
      throw unavailable();
    }
  }
  throw unavailable();
}

/** One request may share the worker across successive events, never the guest heap. */
export function createModelAdapterSandbox(source: string, signal?: AbortSignal) {
  let worker: ReturnType<typeof startWorker> | undefined;
  let pending: ((error?: ProviderHttpError, value?: Payload) => void) | undefined;
  let stopping: Promise<number> | undefined;
  let closed = false;

  function aborted() {
    return signal?.reason instanceof Error && signal.reason.name === 'TimeoutError'
      ? timeout()
      : new ProviderHttpError('provider_cancelled', 0, 'Model adapter cancelled');
  }

  function cancel() {
    pending?.(aborted());
    void dispose();
  }

  async function dispose() {
    if (!closed) {
      closed = true;
      signal?.removeEventListener('abort', cancel);
      stopping = worker?.terminate();
      pending?.(signal?.aborted ? aborted() : invalid());
    }
    await stopping;
  }

  function failed() {
    pending?.(unavailable());
    void dispose();
  }

  function received(result: { json?: string; timeout?: boolean }) {
    if (result.timeout) return pending?.(timeout());
    if (!result.json?.startsWith('{')) return pending?.(invalid());
    try {
      pending?.(undefined, JSON.parse(result.json));
    } catch {
      pending?.(invalid());
    }
  }

  async function execute(phases: Phase[], payload?: Payload): Promise<Payload> {
    if (signal?.aborted) throw aborted();
    if (closed || pending) throw invalid();
    let json: string | undefined;
    if (payload !== undefined) {
      try {
        json = JSON.stringify(payload);
      } catch {
        throw invalid();
      }
      if (!json?.startsWith('{')) throw invalid();
      if (json.length > MODEL_ADAPTER_MAX_BYTES || utf8ByteLength(json) > MODEL_ADAPTER_MAX_BYTES)
        throw phases[0] === 'request'
          ? new ProviderHttpError(
              'provider_request_too_large',
              413,
              'Model adapter input exceeds size limit'
            )
          : new ProviderHttpError(
              'provider_response_too_large',
              502,
              'Model adapter response exceeds size limit'
            );
    }
    if (!worker) {
      worker = startWorker(source);
      worker.on('error', failed);
      worker.on('exit', failed);
      worker.on('message', received);
      signal?.addEventListener('abort', cancel, { once: true });
    }
    const active = worker;
    return new Promise<Payload>((resolve, reject) => {
      // A worker deadline also covers parsing, WASM startup and native operations between interrupts.
      const timer = setTimeout(() => pending?.(timeout()), 3000);
      pending = (error, value) => {
        pending = undefined;
        clearTimeout(timer);
        if (error || !value) {
          void dispose();
          reject(error ?? invalid());
        } else resolve(value);
      };
      try {
        active.postMessage({ phases, json });
      } catch {
        failed();
      }
    });
  }

  return {
    run: (phase: Phase, payload: Payload) => execute([phase], payload),
    validate: (phases: Phase[]) => execute(phases),
    dispose
  };
}

/** Validate the reviewed modules without invoking any inference or discovery handler. */
export async function validateModelServiceAdapters(registration: ModelServiceRegistration) {
  const modules = new Map<string, Set<Phase>>();
  for (const route of registration.routes) {
    if (!route.adapter) continue;
    const source = modelAdapterSource(route);
    if (!source) throw invalid();
    const phases = modules.get(source) ?? new Set<Phase>(['request', 'response']);
    if (route.adapter.stream === 'sse') phases.add('event');
    if (route.adapter.poll) phases.add('poll');
    if (route.adapter.directoryPath) phases.add('directory');
    modules.set(source, phases);
  }
  for (const [source, phases] of modules) {
    const sandbox = createModelAdapterSandbox(source);
    try {
      await sandbox.validate([...phases]);
    } finally {
      await sandbox.dispose();
    }
  }
}

export async function runModelAdapter(
  source: string,
  phase: Phase,
  payload: Payload,
  signal?: AbortSignal
): Promise<Payload> {
  const sandbox = createModelAdapterSandbox(source, signal);
  try {
    return await sandbox.run(phase, payload);
  } finally {
    await sandbox.dispose();
  }
}
