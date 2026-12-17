import { modelSocketQuery } from '@keeco/contracts/model-operation-schema';
import { modelRealtimeGateway } from '@keeco/contracts/model-protocol';
import { newEntityId } from '@keeco/ids';
import { normalizedProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import { connectionModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import {
  adapterAuthentication,
  modelApiKeyHeaders
} from '@keeco/contracts/model-service-interfaces';
import { modelAdapterSource } from '@keeco/model-adapters/model-services/compile';
import { createModelAdapterSandbox } from '@keeco/model-adapters/providers/adapter-sandbox';
import { syncModelServicePolicy } from './model-service-policy.js';
import { protocolAllowsProvider, type AuthorizedModelBinding } from './resolver-core.js';
import {
  currentProviderOrFail,
  validateAuthorizedModelBinding,
  type ModelPrincipal
} from './resolver.js';
import { graphAllows, readProtocolRouteGraph } from './protocol-routing.js';
import type { NativeModelCallDeps } from './operations.js';

export const REALTIME_FRAME_BYTES = modelRealtimeGateway.maxMessageBytes;
type Json = Record<string, unknown>;
type Frame = { type: 'json'; data: Json } | { type: 'binary'; data: string };
type Status = 'cancelled' | 'succeeded' | 'failed';
type Channel = {
  on(type: 'message', cb: (raw: Buffer, binary: boolean) => void): void;
  on(type: 'close', cb: (code: number) => void): void;
  on(type: 'open' | 'error', cb: () => void): void;
  send(data: string | Uint8Array, cb: (error?: Error) => void): void;
  terminate(): void;
};
export type ModelRealtimeDial = (
  url: string,
  headers: Record<string, string>,
  credential?: { parameter: 'apikey'; value: string }
) => Channel;
const failed = () => new Error('model_realtime_unavailable');

/** At 3:2, delay by one third of an input sample so every output uses only received PCM. */
function pcm24k() {
  let prior: number | undefined;
  let odd = false;
  return (pcm: Buffer) => {
    if (pcm.length % 2) throw failed();
    const samples = Math.floor(((pcm.length / 2) * 3 + Number(odd)) / 2);
    if (samples * 2 > REALTIME_FRAME_BYTES) throw failed();
    const output = Buffer.alloc(samples * 2);
    let offset = 0;
    for (let index = 0; index < pcm.length; index += 2) {
      const value = pcm.readInt16LE(index);
      prior ??= value;
      const interpolated = odd ? (2 * prior + value) / 3 : (prior + 2 * value) / 3;
      offset = output.writeInt16LE(Math.round(interpolated), offset);
      if (odd) offset = output.writeInt16LE(value, offset);
      prior = value;
      odd = !odd;
    }
    return output;
  };
}

function frame(raw: Buffer, binary: boolean): Frame {
  if (raw.byteLength > REALTIME_FRAME_BYTES) throw failed();
  if (binary) return { type: 'binary', data: raw.toString('base64') };
  const data = JSON.parse(raw.toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw failed();
  return { type: 'json', data };
}

function encode(value: Json): string | Buffer {
  const { type, data } = value;
  if (
    type === 'binary' &&
    typeof data === 'string' &&
    data.length <= 4 * Math.ceil(REALTIME_FRAME_BYTES / 3)
  ) {
    const bytes = Buffer.from(data, 'base64');
    if (bytes.byteLength <= REALTIME_FRAME_BYTES && bytes.toString('base64') === data) return bytes;
  }
  if (
    type === 'text' &&
    typeof data === 'string' &&
    Buffer.byteLength(data) <= REALTIME_FRAME_BYTES
  )
    return data;
  if (type === 'json' && data && typeof data === 'object' && !Array.isArray(data)) {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) <= REALTIME_FRAME_BYTES) return text;
  }
  throw failed();
}

interface RealtimeOptions extends Pick<
  NativeModelCallDeps,
  'store' | 'policy' | 'credentials' | 'graphs'
> {
  actor: ModelPrincipal;
  binding: AuthorizedModelBinding;
  dial: ModelRealtimeDial;
  signal?: AbortSignal;
  authorize(frameBytes: number): Promise<void>;
  beforeDial?(): Promise<void>;
  receive(data: string | Buffer): Promise<void>;
  settled(status: Status): Promise<void>;
}

/** A socket never follows a new route, service revision, credential or owner mid-stream. */
export async function openRealtimeModel(options: RealtimeOptions) {
  const { binding, actor, store, policy, signal } = options;
  const { provider, route } = binding;
  const registered = connectionModelServiceRoute(provider, route.protocol);
  const adapter = registered?.adapter;
  const source = registered && modelAdapterSource(registered);
  const base = normalizedProviderEndpoint(provider.baseUrl);
  if (
    !adapter ||
    !source ||
    !base?.startsWith('https://') ||
    !['dashscope.asr.realtime', 'model.realtime'].includes(route.protocol)
  )
    throw failed();
  const graphs =
    options.graphs ??
    (store.getProtocolRouteGraph ? { get: store.getProtocolRouteGraph.bind(store) } : undefined);
  const validate = async (size = 0) => {
    if (closed || signal?.aborted) throw failed();
    await options.authorize(size);
    if (!protocolAllowsProvider(route.protocol, provider)) throw failed();
    const [graph] = await Promise.all([
      readProtocolRouteGraph(graphs, binding),
      syncModelServicePolicy(store, provider.tenantId, true)
    ]);
    if (!graphAllows(graph, route.protocol, route.protocol)) throw failed();
    const [current] = await Promise.all([
      currentProviderOrFail((id) => store.getProvider(provider.tenantId, id), binding),
      validateAuthorizedModelBinding(store, policy, actor, binding, graph?.routing?.requiredTags)
    ]);
    if (
      current.credentialRef !== provider.credentialRef ||
      !protocolAllowsProvider(route.protocol, current) ||
      connectionModelServiceRoute(current, route.protocol)?.adapter?.digest !== adapter.digest
    )
      throw failed();
    if (closed || signal?.aborted) throw failed();
  };
  const context = {
    model: route.upstreamModelId,
    protocol: route.protocol,
    sessionId: newEntityId()
  };
  const sandbox = createModelAdapterSandbox(source, signal);
  const resample =
    route.protocol === 'dashscope.asr.realtime' && adapter.inputSampleRate === 24000
      ? pcm24k()
      : undefined;
  const request = (body: Frame | { type: 'open' | 'finish' }) =>
    sandbox.run('request', { ...context, eventId: newEntityId(), body });
  let opened!: () => void;
  let rejected!: (error: Error) => void;
  const connected = new Promise<void>((resolve, reject) => {
    opened = resolve;
    rejected = reject;
  });
  let socket: Channel | undefined;
  let ready = false;
  let finishing = false;
  let finishSent = false;
  let closed: Promise<void> | undefined;
  let check: ReturnType<typeof setInterval> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    void close('cancelled');
  };
  const fail = () => {
    void close('failed');
  };
  const age = setTimeout(fail, 60 * 60_000);
  const opening = setTimeout(fail, 15_000);
  const reset = () => {
    clearTimeout(idle);
    idle = setTimeout(fail, 60_000);
  };
  function close(status: Status) {
    if (!closed) {
      clearTimeout(age);
      clearTimeout(opening);
      clearTimeout(idle);
      clearInterval(check);
      signal?.removeEventListener('abort', cancel);
      closed = Promise.resolve().then(async () => {
        try {
          socket?.terminate();
        } finally {
          await sandbox.dispose();
          await options.settled(status);
        }
      });
      void closed.catch(() => {});
      if (!ready) rejected(failed());
    }
    return closed;
  }
  async function markReady() {
    if (ready || closed) throw failed();
    await validate();
    ready = true;
    clearTimeout(opening);
    reset();
    opened();
  }
  let queue = Promise.resolve();
  let queued = 0,
    bytes = 0;
  function enqueue(size: number, work: () => Promise<void>) {
    if (
      closed ||
      size > REALTIME_FRAME_BYTES ||
      ++queued > 64 ||
      (bytes += size) > 4 * REALTIME_FRAME_BYTES
    ) {
      fail();
      return Promise.reject(failed());
    }
    const task = queue
      .then(async () => {
        if (closed) throw failed();
        await work();
      })
      .finally(() => {
        queued--;
        bytes -= size;
      });
    queue = task.catch(fail);
    return task;
  }
  async function write(result: Json, inputBytes = 0) {
    if (result.type === 'skip') return;
    if (result.type === 'close') return close('succeeded');
    const data = encode(result);
    await validate(Math.max(inputBytes, Buffer.byteLength(data)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(failed()), 10_000);
      socket!.send(data, (error) => {
        clearTimeout(timer);
        if (error) reject(failed());
        else resolve();
      });
    });
    if (!closed) reset();
  }
  signal?.addEventListener('abort', cancel, { once: true });
  const start = async () => {
    await validate();
    const initial = await request({ type: 'open' });
    const key = initial.socket;
    const target =
      key === undefined
        ? adapter
        : typeof key === 'string' && adapter.sockets && Object.hasOwn(adapter.sockets, key)
          ? adapter.sockets[key]
          : undefined;
    if (!target) throw failed();
    const url = new URL(base + target.path);
    url.protocol = 'wss:';
    url.search = new URLSearchParams(modelSocketQuery(target, route.upstreamModelId)).toString();
    const size = initial.type === 'skip' ? 0 : Buffer.byteLength(encode(initial));
    if (closed || signal?.aborted) throw failed();
    await options.beforeDial?.();
    await validate(size);
    const secret = options.credentials.resolve(provider);
    socket = adapter.queryCredential
      ? options.dial(
          url.href,
          { ...adapter.headers },
          { parameter: adapter.queryCredential, value: secret }
        )
      : options.dial(url.href, {
          ...adapter.headers,
          ...modelApiKeyHeaders(adapterAuthentication(adapter.authentication), secret)
        });
    socket.on('error', fail);
    socket.on('close', (code) => {
      if (!closed)
        void enqueue(0, () => close(code === 1000 && ready ? 'succeeded' : 'failed')).catch(fail);
    });
    socket.on('open', () => {
      void enqueue(0, async () => {
        await write(initial);
        if (initial.waitForReady !== true) await markReady();
      }).catch(fail);
    });
    socket.on('message', (raw, binary) => {
      void enqueue(raw.byteLength, async () => {
        const result = await sandbox.run('response', {
          ...context,
          finishing: finishSent,
          body: frame(raw, binary)
        });
        if (result.type === 'skip') return;
        if (result.type === 'ready') return markReady();
        if (!ready) throw failed();
        if (result.type === 'close') return close('succeeded');
        const data = encode(result);
        await validate();
        await options.receive(data);
        if (!closed) reset();
      }).catch(fail);
    });
    let checking = false;
    check = setInterval(() => {
      if (!checking && !closed) {
        checking = true;
        void validate()
          .catch(fail)
          .finally(() => {
            checking = false;
          });
      }
    }, 1000);
  };
  void start().catch(fail);
  await connected;
  return {
    async send(raw: Buffer, binary: boolean) {
      if (finishing) throw failed();
      await enqueue(raw.byteLength, async () => {
        const body = frame(binary && resample ? resample(raw) : raw, binary);
        await write(await request(body), raw.byteLength);
      });
    },
    async finish() {
      if (finishing) return;
      finishing = true;
      await enqueue(0, async () => {
        await write(await request({ type: 'finish' }));
        finishSent = true;
      });
    },
    close: () => close('cancelled')
  };
}
