import { z } from 'zod';

export const MODEL_ADAPTER_MAX_BYTES = 16 * 1024 * 1024;

export const modelAdapterQuerySchema = z
  .strictObject({
    input_audio_format: z.literal('pcm_s16le_16000').optional(),
    voice: z.literal('af_alloy').optional(),
    isProxy: z.literal('1').optional(),
    format: z.literal('pcm').optional(),
    sample_rate: z.literal('16000').optional(),
    heartbeat: z.literal('true').optional(),
    intent: z.literal('transcription').optional()
  })
  .refine((value) => Object.keys(value).length > 0);

export interface ModelAdapterSocket {
  readonly path: string;
  readonly modelQuery?: 'model';
  readonly query?: Readonly<z.infer<typeof modelAdapterQuerySchema>>;
}

export function modelSocketQuery(socket: ModelAdapterSocket, model = '{model}') {
  const query: Record<string, string> = {};
  if (socket.modelQuery) query.model = model;
  for (const [key, value] of Object.entries(socket.query ?? {}))
    if (value !== undefined) query[key] = value;
  return query;
}

export interface ModelAdapterDeclaration extends ModelAdapterSocket {
  readonly protocol: string;
  readonly module: string;
  readonly sockets?: Readonly<Record<string, ModelAdapterSocket>>;
  readonly directoryPath?: string;
  readonly requestEncoding?: 'multipart' | 'form';
  readonly binary?: 'audio';
  readonly inputSampleRate?: 24000;
  readonly queryCredential?: 'apikey';
  readonly clientId?: 'anonymous';
  readonly headers?: {
    readonly 'X-DashScope-Async'?: 'enable';
    readonly 'X-Runway-Version'?: '2024-11-06';
    readonly 'OpenAI-Beta'?: 'realtime=v1';
    readonly 'anthropic-version'?: '2023-06-01';
  };
  readonly video?: {
    readonly statusPath: string;
    readonly statusQuery?: string;
    readonly statusMethod?: 'POST';
    readonly statusField?: string;
    readonly filePath?: string;
    readonly cancelPath?: string;
    readonly contentPath?: string;
    readonly contentSuffix?: 'content';
  };
  readonly authentication?: 'bearer' | 'x-api-key' | 'api-key' | 'x-goog-api-key';
  readonly stream?: 'sse' | 'json';
  readonly poll?: {
    readonly path: string;
    readonly method?: 'GET';
    readonly filePath?: string;
    readonly query?: string;
    readonly intervalMs: number;
    readonly maxAttempts: number;
  };
}

export interface ModelOperationDescription {
  readonly description: string;
  readonly requestEncoding?: 'multipart' | 'form';
  readonly path?: string;
  readonly input: ModelOperationSchema;
  readonly output: ModelOperationSchema;
}

const scalar = z.union([z.string().max(1024), z.number(), z.boolean(), z.null()]);
const field = z
  .string()
  .min(1)
  .max(128)
  .refine((name) => !['constructor', '__proto__', 'prototype'].includes(name));
const common = { description: z.string().max(2048).optional() };
const count = z.number().int().nonnegative();
const schemaNode = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('object'),
    ...common,
    properties: z.record(field, z.unknown()).optional(),
    required: z.array(field).max(128).optional(),
    additionalProperties: z.boolean().optional()
  }),
  z.strictObject({
    type: z.literal('array'),
    ...common,
    items: z.unknown(),
    minItems: count.optional(),
    maxItems: count.optional()
  }),
  z.strictObject({
    type: z.literal('string'),
    ...common,
    minLength: count.optional(),
    maxLength: count.optional(),
    enum: z.array(scalar).min(1).max(128).optional()
  }),
  z.strictObject({
    type: z.enum(['number', 'integer']),
    ...common,
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    enum: z.array(scalar).min(1).max(128).optional()
  }),
  z.strictObject({ type: z.enum(['boolean', 'null']), ...common })
]);

export type ModelOperationSchema = z.infer<typeof schemaNode>;

/** Untrusted schemas cannot supply executable patterns, references, or unbounded recursion. */
export function assertModelOperationSchema(value: unknown): asserts value is ModelOperationSchema {
  let remaining = 256;
  function check(raw: unknown, depth: number) {
    if (depth > 12 || --remaining < 0) throw Error('Model operation schema too complex');
    const node = schemaNode.parse(raw);
    if (depth === 0 && node.type !== 'object') throw Error('Expected an object schema');
    if (node.type === 'object') {
      for (const name of node.required ?? [])
        if (!Object.hasOwn(node.properties ?? {}, name)) throw Error('Unknown required field');
      for (const child of Object.values(node.properties ?? {})) check(child, depth + 1);
    } else if (node.type === 'array') check(node.items, depth + 1);
    const bounds =
      node.type === 'array'
        ? [node.minItems, node.maxItems]
        : node.type === 'string'
          ? [node.minLength, node.maxLength]
          : 'minimum' in node
            ? [node.minimum, node.maximum]
            : [];
    if (bounds[0] !== undefined && bounds[1] !== undefined && bounds[0] > bounds[1])
      throw Error('Invalid schema bounds');
    if ('enum' in node && node.enum?.some((item) => !matchesModelOperationSchema(node, item)))
      throw Error('Invalid enum member');
  }
  check(value, 0);
}

export function matchesModelOperationSchema(schema: ModelOperationSchema, value: unknown): boolean {
  if ('enum' in schema && schema.enum && !schema.enum.some((item) => item === value)) return false;
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      if (schema.required?.some((name) => !Object.hasOwn(value, name))) return false;
      const props = schema.properties ?? {};
      return Object.entries(value).every(([name, item]) =>
        Object.hasOwn(props, name)
          ? matchesModelOperationSchema(props[name] as ModelOperationSchema, item)
          : schema.additionalProperties !== false
      );
    }
    case 'array':
      return (
        Array.isArray(value) &&
        value.length >= (schema.minItems ?? 0) &&
        value.length <= (schema.maxItems ?? Infinity) &&
        value.every((item) =>
          matchesModelOperationSchema(schema.items as ModelOperationSchema, item)
        )
      );
    case 'string': {
      if (typeof value !== 'string') return false;
      if (schema.minLength === undefined && schema.maxLength === undefined) return true;
      let length = 0;
      for (const _character of value) if (++length > (schema.maxLength ?? Infinity)) return false;
      return length >= (schema.minLength ?? 0);
    }
    case 'number':
    case 'integer':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (schema.type !== 'integer' || Number.isInteger(value)) &&
        value >= (schema.minimum ?? -Infinity) &&
        value <= (schema.maximum ?? Infinity)
      );
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
  }
}

export function isModelAdapterRequestPath(path: string) {
  if (typeof path !== 'string' || path.length > 1024) return false;
  return isModelAdapterPath(
    path.replace(/\/\{model\}(?=[:/]|$)/, '/model').replace(/:([a-zA-Z][a-zA-Z0-9_]*)$/, '-$1')
  );
}

export function isModelAdapterId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(value) &&
    !value.includes('..')
  );
}

export function validAdapterOptions(adapter: ModelAdapterDeclaration, protocol: string) {
  const ws = protocol === 'model.realtime' || protocol === 'dashscope.asr.realtime';
  const v = adapter.video;
  return (
    (!v ||
      ((!v.statusQuery || !v.statusMethod) &&
        Boolean(v.statusMethod) === Boolean(v.statusField) &&
        (!v.contentSuffix || !!v.contentPath) &&
        !(v.contentPath && v.filePath))) &&
    (!(adapter.poll?.query || adapter.poll?.filePath) || adapter.poll?.method === 'GET') &&
    (!adapter.queryCredential ||
      (protocol === 'dashscope.asr.realtime' && !adapter.authentication)) &&
    (!adapter.clientId || (!v && !ws)) &&
    (!adapter.inputSampleRate || protocol === 'dashscope.asr.realtime') &&
    (!adapter.sockets ||
      (ws && Object.values(adapter.sockets).every((s) => isModelAdapterPath(s.path)))) &&
    (!adapter.modelQuery || ws) &&
    (!adapter.query || ws) &&
    (!adapter.binary || protocol === 'openai.audio.speech') &&
    (!(ws || v) || (!adapter.requestEncoding && !adapter.path.includes('{model}'))) &&
    (!adapter.poll || (!ws && !v && !adapter.stream))
  );
}

export function isModelAdapterPath(path: string): boolean {
  return (
    typeof path === 'string' &&
    path.length <= 1024 &&
    !path.includes('..') &&
    /^(?:\/[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]*)+$/.test(path)
  );
}

export function isModelAdapterModule(path: string): boolean {
  return (
    typeof path === 'string' &&
    path.length <= 1024 &&
    !path.includes('..') &&
    /^(?:(?!node_modules\/)[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.m?js$/.test(
      path
    )
  );
}
