import type { RecordedExchange } from './cases.js';
import type { OperationContract } from './project.js';
import { NetworkRefusal, type NetworkRequest, type NetworkResponse } from './runner.js';

export interface Exchange {
  method: string;
  url: string;
  status: number;
  type: string;
  body: Uint8Array;
  durationMs: number;
}
export interface NetworkPolicy {
  effect: OperationContract['effect'];
  declared: readonly string[];
  /** Whether the owner lets this project reach an origin it declares. */
  allowed(origin: string): boolean;
  authorize?: (() => Promise<void>) | undefined;
}

const MAX_BODY = 8 * 1024 * 1024;
const reads = new Set(['GET', 'HEAD']);

function admit(policy: NetworkPolicy, method: string, url: URL) {
  if (url.username || url.password || !policy.declared.includes(url.origin))
    throw new NetworkRefusal(
      'network_undeclared',
      `没有声明要访问 ${url.origin}。请写进 keeco.yaml 的 spec.network。`,
      url.origin
    );
  if (!policy.allowed(url.origin))
    throw new NetworkRefusal('network_not_allowed', `还没有允许访问 ${url.origin}。`, url.origin);
  if (policy.effect === 'none' && !reads.has(method))
    throw new NetworkRefusal(
      'network_write',
      `这个操作声明为只读，不能发送 ${method} 请求。会改动外部内容时，请把 effect 改为 external-unknown。`,
      url.origin
    );
}

async function limited(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).byteLength;
    if (size > MAX_BODY) throw new Error('网站返回的内容超过 8 MB。');
    chunks.push(chunk as Uint8Array);
  }
  return Buffer.concat(chunks);
}

/** Sends what the policy admits, and checks every redirect as a request of its own. */
export function liveNetwork(policy: NetworkPolicy, record: (exchange: Exchange) => void) {
  let budget = MAX_BODY;
  let requests = 0;
  return async (request: NetworkRequest, signal: AbortSignal): Promise<NetworkResponse> => {
    const started = Date.now();
    let { method, body } = request;
    let url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of [
      'host',
      'cookie',
      'proxy-authorization',
      'connection',
      'transfer-encoding',
      'content-length',
      'accept-encoding'
    ])
      headers.delete(name);
    for (let hop = 0; ; hop++) {
      if (++requests > 32) throw new Error('本次操作的网络请求超过 32 次。');
      admit(policy, method, url);
      const outbound = new Request(url, {
        method,
        headers,
        redirect: 'manual',
        signal,
        ...(body ? { body: Buffer.from(body) } : {})
      });
      let prepared;
      if (url.protocol === 'https:') {
        const { createPublicHttpsTransport } = await import('@keeco/connections');
        prepared = await createPublicHttpsTransport({ maxResponseBytes: MAX_BODY }).prepare(
          outbound
        );
      }
      await policy.authorize?.();
      signal.throwIfAborted();
      const response = prepared ? await prepared.send(outbound) : await fetch(outbound);
      const location = response.headers.get('location');
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        if (hop === 5) throw new Error('重定向次数过多。');
        const next = new URL(location, url);
        if (response.status === 303 || (response.status < 303 && method === 'POST')) {
          method = 'GET';
          body = undefined;
          headers.delete('content-type');
        }
        if (next.origin !== url.origin) {
          for (const name of [...headers.keys()]) headers.delete(name);
          if (body) throw new Error('不能把请求内容重定向到其他网站。');
        }
        url = next;
        continue;
      }
      const content = await limited(response);
      budget -= content.byteLength;
      if (budget < 0) throw new Error('本次操作的网络响应超过 8 MB。');
      record({
        method: request.method,
        url: request.url,
        status: response.status,
        type: response.headers.get('content-type') ?? '',
        body: content,
        durationMs: Date.now() - started
      });
      // The body is decoded already; its original length and encoding no longer apply.
      const kept = [...response.headers].filter(
        ([name]) => !['content-encoding', 'content-length', 'set-cookie'].includes(name)
      );
      return { url: url.href, status: response.status, headers: kept, body: content };
    }
  };
}

/** Answers from what a case recorded, once each and in order for the same address. */
export function recordedNetwork(
  policy: Pick<NetworkPolicy, 'effect' | 'declared'>,
  recorded: readonly RecordedExchange[],
  read: (file: string) => Uint8Array | undefined,
  record: (exchange: Exchange) => void
) {
  const left = [...recorded];
  return async (request: NetworkRequest): Promise<NetworkResponse> => {
    const url = new URL(request.url);
    admit({ ...policy, allowed: () => true }, request.method, url);
    const index = left.findIndex(
      (entry) =>
        entry.method.toUpperCase() === request.method && new URL(entry.url).href === url.href
    );
    if (index < 0)
      throw new NetworkRefusal(
        'network_unrecorded',
        `用例里没有录制 ${request.method} ${request.url} 的响应。`
      );
    const [entry] = left.splice(index, 1) as [RecordedExchange];
    const body = entry.file
      ? (read(`tests/${entry.file}`) ?? new Uint8Array())
      : new TextEncoder().encode(
          entry.json === undefined ? (entry.text ?? '') : JSON.stringify(entry.json)
        );
    const type =
      entry.type ??
      (entry.json !== undefined || entry.file?.endsWith('.json')
        ? 'application/json; charset=utf-8'
        : 'text/plain; charset=utf-8');
    record({
      method: request.method,
      url: request.url,
      status: entry.status,
      type,
      body,
      durationMs: 0
    });
    return { url: url.href, status: entry.status, headers: [['content-type', type]], body };
  };
}
