import {
  adapterAuthentication,
  modelApiKeyHeaders
} from '@keeco/contracts/model-service-interfaces';
import {
  matchesModelOperationSchema,
  isModelAdapterId,
  MODEL_ADAPTER_MAX_BYTES
} from '@keeco/contracts/model-operation-schema';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { normalizedProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import type { RegisteredModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { modelAdapterSource } from '../model-services/compile.js';
import { createModelAdapterSandbox } from './adapter-sandbox.js';
import { ProviderHttpError } from './errors.js';
import { readResponseLimited } from './http.js';
import { asRecord, usageFromUnknown } from './parse.js';
import { iterateSse } from './sse.js';
import type { ProviderUsage } from './types.js';

type Json = Record<string, unknown>;
type Sandbox = ReturnType<typeof createModelAdapterSandbox>;
const invalid = () =>
  new ProviderHttpError('provider_invalid_response', 502, 'Invalid model adapter output');

async function adapterForm(form: FormData, signal: AbortSignal): Promise<Json> {
  const body: Json = Object.create(null);
  let remaining = MODEL_ADAPTER_MAX_BYTES;
  for (const [key, entry] of form) {
    signal.throwIfAborted();
    remaining -=
      key.length + (typeof entry === 'string' ? entry.length : Math.ceil(entry.size / 3) * 4);
    if (remaining < 0)
      throw new ProviderHttpError(
        'provider_request_too_large',
        413,
        'Model adapter input exceeds size limit'
      );
    let value: string | Json;
    if (typeof entry === 'string') value = entry;
    else {
      const bytes = new Uint8Array(await entry.arrayBuffer());
      const chunks: string[] = [];
      const chunkSize = 3 * 4096;
      for (let start = 0; start < bytes.length; start += chunkSize)
        chunks.push(encodeBase64Text(bytes.subarray(start, start + chunkSize)));
      value = { name: entry.name, mediaType: entry.type, data: chunks.join('') };
    }
    const prior = body[key];
    if (Array.isArray(prior)) prior.push(value);
    else body[key] = prior === undefined ? value : [prior, value];
  }
  return body;
}

function fileBytes(data: unknown) {
  if (typeof data !== 'string' || !data) throw invalid();
  let raw: string;
  try {
    raw = atob(data);
    if (btoa(raw) !== data) throw invalid();
  } catch {
    throw invalid();
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function formBody(payload: Json) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(payload)) {
    if (!['number', 'string', 'boolean'].includes(typeof value)) throw invalid();
    form.append(key, String(value));
  }
  return form;
}
function multipartBody(payload: Json) {
  const form = new FormData();
  let count = 0;
  for (const [key, field] of Object.entries(payload)) {
    if (!/^[a-zA-Z0-9_.-]{1,128}(?:\[\])?$/.test(key)) throw invalid();
    for (const value of Array.isArray(field) ? field : [field]) {
      if (++count > 1024) throw invalid();
      if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
        form.append(key, String(value));
        continue;
      }
      const file = asRecord(value);
      const name = file?.name || 'upload';
      const type = file?.mediaType || 'application/octet-stream';
      if (
        !file ||
        typeof name !== 'string' ||
        name.length > 255 ||
        /[\r\n\0"\\/]/.test(name) ||
        typeof type !== 'string' ||
        !/^[\w.+-]{1,64}\/[\w.+-]{1,128}$/.test(type)
      )
        throw invalid();
      form.append(key, new Blob([fileBytes(file.data)], { type }), name);
    }
  }
  return form;
}
const audioType = /^audio\/(?:aac|flac|mp3|mpeg|ogg|opus|pcm|wav|webm|x-wav)$/;
async function binaryAudio(response: Response, requestId?: string) {
  let type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  let data: BodyInit | null = response.body;
  if (type === 'application/octet-stream') {
    const bytes = await readResponseLimited(response, MODEL_ADAPTER_MAX_BYTES);
    const magic = String.fromCharCode(...bytes.subarray(0, 12));
    if (magic.startsWith('RIFF') && magic.slice(8) === 'WAVE') type = 'audio/wav';
    else if (magic.startsWith('ID3') || (bytes[0] === 255 && (bytes[1]! & 0xe6) === 0xe2))
      type = 'audio/mpeg';
    else if (magic.startsWith('OggS')) type = 'audio/ogg';
    else if (magic.startsWith('fLaC')) type = 'audio/flac';
    else throw invalid();
    data = new Uint8Array(bytes);
  }
  if (!type || !audioType.test(type) || !data) throw invalid();
  const headers = new Headers({ 'content-type': type });
  if (requestId) headers.set('x-request-id', requestId);
  return new Response(data, { headers });
}
function speechResponse({ mediaType, data }: Json, headers: Headers) {
  if (
    typeof mediaType !== 'string' ||
    !audioType.test(mediaType) ||
    typeof data !== 'string' ||
    !data
  )
    throw invalid();
  const bytes = fileBytes(data);
  headers.set('content-type', mediaType);
  return new Response(bytes, { headers });
}

function waitForPoll(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function eventResponse(
  response: Response,
  sandbox: Sandbox,
  context: Json,
  signal: AbortSignal,
  timeout: number
) {
  const stop = new AbortController();
  const frames = iterateSse(response, 128 * 1024 * 1024, timeout, stop.signal);
  const encoder = new TextEncoder();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    stop.abort();
    signal.removeEventListener('abort', cancel);
    await sandbox.dispose();
    await frames.return(undefined);
  }
  const cancel = () => {
    void close().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            signal.throwIfAborted();
            const frame = await frames.next();
            if (frame.done) {
              await close();
              controller.close();
              return;
            }
            const result = await sandbox.run('event', { ...context, ...frame.value });
            if (result.skip === true) continue;
            if (
              result.event !== undefined &&
              (typeof result.event !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(result.event))
            )
              throw invalid();
            const data =
              result.data === '[DONE]'
                ? '[DONE]'
                : asRecord(result.data)
                  ? JSON.stringify(result.data)
                  : undefined;
            if (!data) throw invalid();
            const type = result.event ? 'event: ' + result.event + '\n' : '';
            controller.enqueue(encoder.encode(type + 'data: ' + data + '\n\n'));
            return;
          }
        } catch (error) {
          await close().catch(() => {});
          controller.error(error);
        }
      },
      cancel: close
    }),
    { headers: { 'content-type': 'text/event-stream' } }
  );
}

export function extensionContract(route: RegisteredModelServiceRoute, body: Json) {
  const name = body.operation;
  if (
    typeof name === 'string' &&
    Object.hasOwn(route.operations, name) &&
    route.operations[name] === body.version &&
    route.operationSchemas &&
    Object.hasOwn(route.operationSchemas, name) &&
    Object.keys(body).every((k) => ['model', 'operation', 'version', 'input'].includes(k))
  ) {
    const spec = route.operationSchemas[name]!;
    if (matchesModelOperationSchema(spec.input, body.input)) return spec;
  }
  throw new ProviderHttpError(
    'provider_unsupported_protocol',
    400,
    'Unknown model operation, version or invalid input'
  );
}

interface AdapterExchange {
  route: RegisteredModelServiceRoute;
  clientId?: string;
  baseUrl: string;
  model: string;
  operation: string;
  body: Json | FormData;
  apiKey: string;
  signal: AbortSignal;
  timeout: number;
  fetchImpl: typeof fetch;
  authorize: (poll: boolean) => Promise<void>;
  accepted: (id: string) => Promise<void>;
  usage: (usage: ProviderUsage) => void;
  touch: () => void;
}

/** Only JSON crosses the guest boundary. The host selects the sealed origin, path and credential. */
export async function adapterExchange(input: AdapterExchange): Promise<Response> {
  const { route, model, signal } = input;
  const adapter = route.adapter;
  const source = modelAdapterSource(route);
  const base = normalizedProviderEndpoint(input.baseUrl);
  if (!adapter || !source || !base?.startsWith('https://'))
    throw new ProviderHttpError(
      'provider_unsupported_protocol',
      400,
      'Missing model adapter or invalid endpoint'
    );
  const body = input.body instanceof FormData ? await adapterForm(input.body, signal) : input.body;
  const spec = route.protocol === 'model.extension' ? extensionContract(route, body) : undefined;
  const context = {
    model,
    protocol: route.protocol,
    operation: spec ? body.operation : input.operation,
    ...(spec ? { version: body.version } : {}),
    stream: adapter.stream === 'sse' && (body.stream === true || input.operation === 'stream')
  };
  const sandbox = createModelAdapterSandbox(source, signal);
  let streaming = false;
  let current: Response | undefined;
  const send = async (payload: Json, poll: boolean) => {
    let path = poll ? adapter.poll!.path : (spec?.path ?? adapter.path);
    if (path.includes('{model}')) {
      if (!isModelAdapterId(model)) throw invalid();
      path = path.replace('{model}', model);
    }
    const get = poll && adapter.poll?.method === 'GET';
    if (get && payload.file_id !== undefined) {
      if (!adapter.poll?.filePath || !isModelAdapterId(payload.file_id)) throw invalid();
      path = adapter.poll.filePath + '?file_id=' + payload.file_id;
    } else if (get) {
      if (!isModelAdapterId(payload.id)) throw invalid();
      path += adapter.poll?.query ? '?' + adapter.poll.query + '=' + payload.id : '/' + payload.id;
    }
    const encoding = poll ? undefined : (spec?.requestEncoding ?? adapter.requestEncoding);
    const headers = {
      ...(!get &&
        encoding !== 'multipart' && {
          'content-type':
            encoding === 'form' ? 'application/x-www-form-urlencoded' : 'application/json'
        }),
      ...adapter.headers,
      ...modelApiKeyHeaders(adapterAuthentication(adapter.authentication), input.apiKey)
    };
    const encoded = get
      ? undefined
      : encoding === 'multipart'
        ? multipartBody(payload)
        : encoding === 'form'
          ? formBody(payload)
          : JSON.stringify(payload);
    await input.authorize(poll);
    signal.throwIfAborted();
    return input.fetchImpl(base + path, {
      method: get ? 'GET' : 'POST',
      headers,
      ...(encoded !== undefined && { body: encoded }),
      redirect: 'manual',
      signal
    });
  };
  try {
    const outgoing = await sandbox.run('request', {
      ...context,
      ...(adapter.clientId && input.clientId && { clientId: input.clientId }),
      body: spec ? body.input : body
    });
    current = await send(outgoing, false);
    const id = current.headers.get('x-request-id') ?? current.headers.get('request-id');
    const requestId = id && /^[\x21-\x7e]{1,256}$/.test(id) ? id : undefined;
    if (requestId) await input.accepted(requestId);
    let pending: unknown;
    for (let attempt = 0; ; attempt++) {
      if (!current.ok) return current;
      if (adapter.binary === 'audio') return await binaryAudio(current, requestId);
      if (current.headers.get('content-type')?.includes('text/event-stream')) {
        if (!context.stream || adapter.stream !== 'sse') throw invalid();
        const response = eventResponse(current, sandbox, context, signal, input.timeout);
        if (requestId) response.headers.set('x-request-id', requestId);
        streaming = true;
        return response;
      }
      const bytes = await readResponseLimited(current, MODEL_ADAPTER_MAX_BYTES);
      let data: unknown;
      try {
        data = JSON.parse(decodeUtf8Bytes(bytes));
      } catch {
        throw invalid();
      }
      const result = await sandbox.run('response', {
        ...context,
        body: data,
        status: current.status,
        ...(attempt && { pending }),
        attempt
      });
      if (result.pending !== undefined) {
        const poll = adapter.poll;
        if (!poll || !asRecord(result.pending) || result.body !== undefined) throw invalid();
        if (attempt >= poll.maxAttempts)
          throw new ProviderHttpError(
            'provider_timeout',
            504,
            'Model adapter polling limit reached'
          );
        input.touch();
        await waitForPoll(poll.intervalMs, signal);
        const next = await sandbox.run('poll', {
          ...context,
          pending: result.pending,
          attempt: attempt + 1
        });
        pending = result.pending;
        current = await send(next, true);
        continue;
      }
      const output = asRecord(result.body);
      if (!output || (spec && !matchesModelOperationSchema(spec.output, output))) throw invalid();
      if (result.usage !== undefined) {
        const usage = usageFromUnknown(result.usage, 'openai');
        if (
          !usage ||
          !Object.values(usage).every((n) => Number.isSafeInteger(n) && n >= 0) ||
          usage.totalTokens < usage.promptTokens + usage.completionTokens
        )
          throw invalid();
        input.usage(usage);
      }
      const headers = new Headers();
      if (requestId) headers.set('x-request-id', requestId);
      return route.protocol === 'openai.audio.speech'
        ? speechResponse(output, headers)
        : Response.json(output, { headers });
    }
  } catch (error) {
    await current?.body?.cancel().catch(() => {});
    throw error;
  } finally {
    if (!streaming) await sandbox.dispose();
  }
}
