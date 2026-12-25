import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import {
  modelApiKeyHeaders,
  modelProtocolAuthentication,
  modelProtocolHeaders
} from '@keeco/contracts/model-service-interfaces';
import { normalizedProviderEndpoint, versionedBase } from '@keeco/contracts/provider-endpoint';
import { modelParameterProfileSchema } from '@keeco/contracts/omniroute/model-parameters';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { z } from 'zod';

const inFlight = new AsyncLocalStorage();
const requests = channel('http.client.request.start');

export async function measureInferenceConnection(send) {
  const timing = { connectMs: null };
  const observe = ({ request }) => {
    if (inFlight.getStore() !== timing) return;
    const socket = request.socket;
    if (!socket || request.reusedSocket) return;
    const start = performance.now();
    socket.once(socket.encrypted ? 'secureConnect' : 'connect', () => {
      timing.connectMs = Math.round(performance.now() - start);
    });
  };
  requests.subscribe(observe);
  try {
    const { status, headers, body } = await inFlight.run(timing, send);
    return { status, headers, body, ...timing };
  } finally {
    requests.unsubscribe(observe);
  }
}

const positive = z.int().positive();
function refuse(code) {
  throw Object.assign(new Error(code), { dispatched: false, code });
}
const rate = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(z.string().regex(/^\d{1,26}(?:\.\d{1,12})?$/));
const config = z.strictObject({
  protocol: z.enum(['openai.chat', 'anthropic.messages']),
  baseUrl: z
    .string()
    .max(2048)
    .transform(normalizedProviderEndpoint)
    .refine((url) => url?.startsWith('https://')),
  modelId: z.string().trim().min(1).max(256),
  parameterProfile: modelParameterProfileSchema.optional(),
  contextLength: positive,
  maxOutputTokens: positive,
  requestLimit: positive,
  spendLimitMicros: positive,
  pricing: z.strictObject({
    currency: z.string().regex(/^[A-Z]{3}$/),
    inputPer1k: rate,
    outputPer1k: rate,
    implicitCacheHitPer1k: rate.optional(),
    explicitCacheReadPer1k: rate.optional(),
    cacheCreationPer1k: rate.optional(),
    reasoningOutputPer1k: rate.optional()
  })
});

const credentials = z.strictObject({
  settings: config,
  apiKey: z.string().regex(/^[\x21-\x7e]{1,4096}$/)
});

// A single pipe from the caller keeps credentials out of argv and child environments.
export async function openIsolatedInference(input) {
  if (!input || input.isTTY) throw new Error('Pipe isolated settings and apiKey as JSON to stdin');
  const bytes = Buffer.alloc(65536);
  let size = 0;
  let parsed;
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || chunk.length > bytes.length - size) throw new Error();
      size += chunk.copy(bytes, size);
    }
    parsed = credentials.safeParse(JSON.parse(bytes.toString('utf8', 0, size)));
  } catch {
    // JSON syntax errors can quote the input, including the credential.
    throw new Error('Invalid isolated inference input');
  } finally {
    bytes.fill(0);
  }
  if (!parsed.success) throw new Error('Invalid isolated inference settings or apiKey');
  const { baseUrl, ...settings } = parsed.data.settings;
  let key = parsed.data.apiKey;
  const { protocol, modelId, requestLimit, maxOutputTokens } = settings;
  const url =
    versionedBase(baseUrl) +
    (protocol === 'anthropic.messages' ? '/messages' : '/chat/completions');
  const transport = createModelProviderFetch({ allowPrivate: false });
  const attempts = new Set();
  const lifetime = new AbortController();
  return {
    ...settings,
    async request(body, signal, identity) {
      // The isolated host's gateway authorizes this attempt and reserves its spend.
      const id = identity?.requestId ?? identity?.attemptId;
      const limits = [body.max_completion_tokens, body.max_tokens].filter((n) => n !== undefined);
      if (
        typeof id !== 'string' ||
        !id ||
        attempts.has(id) ||
        body.model !== modelId ||
        limits.length !== 1 ||
        !Number.isSafeInteger(limits[0]) ||
        limits[0] <= 0 ||
        limits[0] > maxOutputTokens
      )
        refuse('acceptance_unverified_attempt');
      if (attempts.size >= requestLimit) refuse('acceptance_request_limit');
      const active = AbortSignal.any([signal, lifetime.signal]);
      active.throwIfAborted();
      attempts.add(id);
      return measureInferenceConnection(() =>
        transport(url, {
          method: 'POST',
          signal: active,
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            ...modelProtocolHeaders(protocol),
            ...modelApiKeyHeaders(modelProtocolAuthentication(protocol), key)
          },
          body: JSON.stringify(body)
        })
      );
    },
    async close() {
      lifetime.abort();
      key = '';
    }
  };
}
