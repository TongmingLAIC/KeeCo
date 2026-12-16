import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import {
  modelApiKeyHeaders,
  modelProtocolAuthentication,
  modelProtocolHeaders
} from '@keeco/contracts/model-service-interfaces';
import { normalizedProviderEndpoint, versionedBase } from '@keeco/contracts/provider-endpoint';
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

export async function openIsolatedInference(env = process.env) {
  let raw;
  try {
    raw = JSON.parse(env.KEECO_HARNESS_INFERENCE ?? 'null');
  } catch {
    throw new Error('Invalid KEECO_HARNESS_INFERENCE JSON');
  }
  const parsed = config.safeParse(raw);
  const key = env.KEECO_HARNESS_INFERENCE_API_KEY;
  if (!parsed.success || typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key))
    throw new Error(
      'Explicit isolated KEECO_HARNESS_INFERENCE and KEECO_HARNESS_INFERENCE_API_KEY required'
    );

  const { baseUrl, ...settings } = parsed.data;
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
    }
  };
}
