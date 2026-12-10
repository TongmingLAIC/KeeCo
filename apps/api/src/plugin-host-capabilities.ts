import type { ModelGenerateRequest, ModelResponse } from '@keeco/agent-protocol';
import {
  pluginDeliveryDocumentSchema,
  type PluginDeliveryAttachment,
  type PluginDeliveryDocument
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { pluginNetworkReader } from '@keeco/plugins/composition/network-reader';
import type { SafeWebTransport } from '@keeco/websearch';
import { z } from 'zod';
import type { PluginEngineCall, PluginEngineRegistration } from './plugin-engine-host.js';

/** Diagnostics retain a code, never provider bodies, credentials or source HTML. */
export function pluginHostErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const candidate = 'code' in error ? error.code : error.message.split(':', 1)[0];
  return typeof candidate === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(candidate)
    ? candidate
    : error.name;
}

/**
 * Diagnostic keys a trusted host port may attach to its own error (see
 * `SpeechDiagnostic`). The same whitelist is applied by the knowledge
 * adapter, so both log lines show the same bounded facts.
 */
const hostErrorDiagnosticKeys = [
  'url',
  'model',
  'voice',
  'inputChars',
  'status',
  'reason',
  'upstreamMessage',
  'segmentIndex',
  'segmentCount'
] as const;

/**
 * Bounded diagnostic detail a trusted host port attached to an error. Only
 * whitelisted keys and only bounded primitives are kept, so neither the
 * narration text nor the credential can ride into the operator log, even
 * through an unexpected property or a nested object.
 */
export function pluginHostErrorDetail(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof Error)) return undefined;
  const detail = (error as { speechDiagnostic?: unknown }).speechDiagnostic;
  if (!detail || typeof detail !== 'object') return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of hostErrorDiagnosticKeys) {
    const value = (detail as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value)) kept[key] = value;
    else if (typeof value === 'string' && value.length <= 300) kept[key] = value;
  }
  return Object.keys(kept).length ? kept : undefined;
}

/**
 * The log fields that explain a failed port call: the host-authored `detail`
 * when the port classified the failure, and otherwise the underlying error
 * code from the cause chain (Node surfaces `fetch failed` with the real
 * `ECONNREFUSED` / `UND_ERR_*` code on `cause`). Only codes are read, never
 * messages, which can embed hosts, URLs or request data.
 */
export function pluginHostErrorLogFields(error: unknown): Record<string, unknown> {
  const detail = pluginHostErrorDetail(error);
  if (detail) return { detail };
  const codes: string[] = [];
  let current = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; current && depth < 4; depth++) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(record.code))
      codes.push(record.code);
    current = record.cause;
  }
  return codes.length ? { cause: codes.join('|') } : {};
}

const artifactMime = z.enum([
  'text/markdown',
  'text/plain',
  'application/json',
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg'
]);

const text = z.string().max(100000);
const toolCall = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('function').optional(),
  function: z.object({ name: z.string().min(1).max(100), arguments: text })
});
const chat = z.strictObject({
  messages: z
    .array(
      z.object({
        role: z.enum(['system', 'user', 'assistant', 'tool']),
        content: text.nullable().optional(),
        tool_call_id: z.string().max(200).optional(),
        tool_calls: z.array(toolCall).max(12).optional(),
        reasoning_content: text.optional()
      })
    )
    .min(1)
    .max(64),
  max_tokens: z.number().int().min(1).max(8192),
  tools: z
    .array(
      z.object({
        type: z.literal('function'),
        function: z.object({
          name: z.string().min(1).max(100),
          description: z.string().max(4000),
          parameters: z.record(z.string(), z.unknown())
        })
      })
    )
    .max(12)
    .optional(),
  tool_choice: z.enum(['auto', 'none']).optional()
});

/** Wire conversion only: model selection and credentials are never accepted from the app. */
export function pluginModelRequest(value: unknown): ModelGenerateRequest {
  const input = chat.parse(value);
  return {
    transcript: input.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role as 'user' | 'assistant' | 'tool',
        content: m.content ?? '',
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        ...(m.tool_calls
          ? {
              toolCalls: m.tool_calls.map((c) => ({
                id: c.id,
                name: c.function.name,
                arguments: c.function.arguments
              }))
            }
          : {}),
        ...(m.reasoning_content ? { reasoning: m.reasoning_content } : {})
      })),
    instructions: input.messages.filter((m) => m.role === 'system').map((m) => m.content ?? ''),
    tools:
      input.tool_choice === 'none'
        ? []
        : (input.tools ?? []).map((t) => ({
            id: t.function.name,
            description: t.function.description,
            inputSchema: t.function.parameters
          })),
    stream: false,
    // The host's configured output capacity applies. Upstream max_tokens is a
    // validated hint, not evidence of a provider input count. The governed
    // gateway independently reserves and enforces any parent goal budget.
    auditRequestId: newEntityId()
  };
}

export { pluginNetworkReader } from '@keeco/plugins/composition/network-reader';

export type KnowledgeSettingsOperation =
  | 'knowledge.plans.list'
  | 'knowledge.plans.save'
  | 'knowledge.plans.remove'
  | 'knowledge.sources.preview'
  | 'knowledge.sources.add'
  | 'knowledge.sources.update'
  | 'knowledge.sources.remove'
  | 'knowledge.speech.get'
  | 'knowledge.speech.save'
  | 'knowledge.speech.verify'
  | 'knowledge.speech.voice.remove'
  | 'knowledge.config.get'
  | 'knowledge.config.save';

export function createPluginHostCapabilities(options: {
  input: PluginEngineCall;
  registration: PluginEngineRegistration;
  network: SafeWebTransport;
  guard<T>(work: () => Promise<T>): Promise<T>;
  model(
    request: ModelGenerateRequest
  ): Promise<Partial<Pick<ModelResponse, 'content' | 'toolCalls' | 'reasoning'>>>;
  onError?(operation: string, error: unknown): void;
  onOperation?(operation: string, phase: 'start' | 'end', elapsedMs: number): void;
  progress?(value: { stage: string; message: string }): Promise<void>;
  deliver?(value: {
    title: string;
    text: string;
    artifactId: string;
    evidenceId?: string | undefined;
    partial: boolean;
    mediaType: string;
    fileName: string;
    sizeBytes: number;
    posterId?: string | undefined;
    attachments?: PluginDeliveryAttachment[];
    /** The structured copy of the delivered document, for readers that lay it out. */
    document?: PluginDeliveryDocument | undefined;
  }): Promise<void>;
  knowledgePlans?(operation: KnowledgeSettingsOperation): Promise<unknown>;
  artifactContext?(): Promise<unknown>;
  readArtifact?(id: string): Promise<unknown>;
  speech?(value: unknown): Promise<unknown>;
  /** Whether video can be rendered right now; the adapter asks before it starts. */
  videoAvailability?(): Promise<unknown>;
  videoRender?(value: unknown): Promise<unknown>;
  publish(input: {
    name: string;
    mime: string;
    data: Buffer;
  }): Promise<{ id: string; mime: string }>;
  projectSource?(value: unknown): Promise<unknown>;
  installPlugin?(value: unknown): Promise<unknown>;
  validatePlugin?(value: unknown): Promise<unknown>;
}) {
  const { input, registration } = options;
  let modelCalls = 0,
    speechCalls = 0,
    videoRenderCalls = 0,
    artifactCalls = 0,
    artifactBytes = 0;
  const allowed = new Set(registration.capabilities ?? []);
  const published = new Map<
    string,
    { name: string; mime: string; size: number; markdown?: string }
  >();
  const describeAttachment = (artifactId: string, posterId?: string): PluginDeliveryAttachment => {
    const file = published.get(artifactId);
    if (
      !file ||
      (posterId &&
        (file.mime !== 'video/mp4' || !published.get(posterId)?.mime.startsWith('image/')))
    )
      throw new Error('app_host_delivery_invalid');
    return {
      artifactId,
      mediaType: file.mime,
      fileName: file.name,
      sizeBytes: file.size,
      ...(posterId ? { posterId } : {})
    };
  };
  let delivered = false;
  const readNetwork = pluginNetworkReader(
    options.network,
    registration.networkHosts ?? [],
    input.invocation.principal.tenantId,
    input.signal,
    input.assertCurrent
  );
  return {
    async call(operation: string, value: unknown): Promise<unknown> {
      const started = performance.now();
      options.onOperation?.(operation, 'start', 0);
      try {
        await input.assertCurrent();
        input.signal.throwIfAborted();
        if (operation === 'capabilities') return [...allowed];
        if (!allowed.has(operation)) throw new Error('app_host_capability_unavailable');
        return await options
          .guard(async () => {
            if (
              operation === 'knowledge.plans.list' ||
              operation === 'knowledge.plans.save' ||
              operation === 'knowledge.plans.remove' ||
              operation === 'knowledge.sources.preview' ||
              operation === 'knowledge.sources.add' ||
              operation === 'knowledge.sources.update' ||
              operation === 'knowledge.sources.remove' ||
              operation === 'knowledge.speech.get' ||
              operation === 'knowledge.speech.save' ||
              operation === 'knowledge.speech.verify' ||
              operation === 'knowledge.speech.voice.remove' ||
              operation === 'knowledge.config.get' ||
              operation === 'knowledge.config.save'
            ) {
              if (
                input.executableId !== 'bundle.knowledge-subscription' ||
                input.toolName !== operation ||
                !options.knowledgePlans
              )
                throw new Error('app_host_capability_unavailable');
              // Plan fields come exclusively from the original authorized dispatch.
              z.strictObject({}).parse(value);
              return options.knowledgePlans(operation);
            }
            if (operation === 'artifacts.context' && options.artifactContext) {
              z.strictObject({}).parse(value);
              return options.artifactContext();
            }
            if (operation === 'artifacts.read' && options.readArtifact)
              return options.readArtifact(z.strictObject({ id: z.uuidv7() }).parse(value).id);
            if (operation === 'speech.synthesize' && options.speech) {
              if (++speechCalls > 1) throw new Error('app_host_speech_budget_exhausted');
              return options.speech(value);
            }
            if (operation === 'video.availability' && options.videoAvailability) {
              z.strictObject({}).parse(value);
              return options.videoAvailability();
            }
            if (operation === 'video.render' && options.videoRender) {
              // One render per invocation; the renderer owns its own deadlines.
              if (++videoRenderCalls > 1) throw new Error('app_host_video_budget_exhausted');
              return options.videoRender(value);
            }
            if (operation === 'artifacts.deliver' && options.deliver) {
              const delivery = z
                .strictObject({
                  artifactId: z.uuidv7(),
                  evidenceId: z.uuidv7().optional(),
                  posterId: z.uuidv7().optional(),
                  attachments: z
                    .array(
                      z.strictObject({ artifactId: z.uuidv7(), posterId: z.uuidv7().optional() })
                    )
                    .max(8)
                    .optional(),
                  title: z.string().min(1).max(200),
                  partial: z.boolean().default(false),
                  document: z.unknown().optional()
                })
                .parse(value);
              // The document is what the conversation lays out, so it is bounded before it is recorded.
              const parsed =
                delivery.document === undefined
                  ? undefined
                  : pluginDeliveryDocumentSchema.safeParse(delivery.document);
              if (delivery.document !== undefined && !parsed?.success)
                throw new Error('app_host_delivery_invalid');
              const document = parsed?.success ? parsed.data : undefined;
              const artifact = published.get(delivery.artifactId);
              const evidence = delivery.evidenceId ? published.get(delivery.evidenceId) : undefined;
              if (
                delivered ||
                !artifact ||
                (artifact.mime === 'text/markdown' && artifact.markdown === undefined) ||
                (delivery.evidenceId && evidence?.mime !== 'application/json')
              )
                throw new Error('app_host_delivery_invalid');
              const primary = describeAttachment(delivery.artifactId, delivery.posterId);
              const used = new Set([primary.artifactId]);
              const attachments = delivery.attachments?.map(({ artifactId, posterId }) => {
                if (used.has(artifactId)) throw new Error('app_host_delivery_invalid');
                used.add(artifactId);
                return describeAttachment(artifactId, posterId);
              });
              // A document shows only the pictures this delivery attaches.
              for (const { image } of document?.items ?? [])
                if (
                  image &&
                  !attachments?.some(
                    (file) =>
                      file.artifactId === image.artifactId && file.mediaType.startsWith('image/')
                  )
                )
                  throw new Error('app_host_delivery_invalid');
              const link = (id: string) => `/api/v1/agent-attachments/download?attachmentId=${id}`;
              const label =
                artifact.mime === 'text/markdown'
                  ? '下载简报'
                  : artifact.mime.startsWith('video/')
                    ? '下载视频'
                    : '下载附件';
              const text =
                (artifact.markdown ? artifact.markdown + '\n\n' : '') +
                `[${label}](${link(delivery.artifactId)})` +
                (delivery.evidenceId ? ` · [来源证据](${link(delivery.evidenceId)})` : '');
              delivered = true;
              try {
                await options.deliver({
                  ...primary,
                  title: delivery.title,
                  partial: delivery.partial,
                  evidenceId: delivery.evidenceId,
                  text,
                  ...(attachments?.length ? { attachments } : {}),
                  ...(document ? { document } : {})
                });
              } catch (error) {
                delivered = false;
                throw error;
              }
              return { delivered: true };
            }
            if (operation === 'progress.report' && options.progress) {
              const progress = z
                .strictObject({
                  stage: z.enum(['discover', 'fetch', 'analyze', 'images', 'deliver', 'failed']),
                  message: z.string().min(1).max(240)
                })
                .parse(value);
              await options.progress(progress);
              return null;
            }
            if (operation === 'ids.allocate') return newEntityId();
            if (operation === 'projects.source' && options.projectSource)
              return options.projectSource(value);
            if (operation === 'plugins.validate' && options.validatePlugin)
              return options.validatePlugin(value);
            if (operation === 'plugins.install' && options.installPlugin)
              return options.installPlugin(value);
            if (operation === 'model.chat') {
              if (++modelCalls > 8) throw new Error('app_host_model_budget_exhausted');
              const request = pluginModelRequest(value);
              const configuredTimeout = Number(registration.configuration.modelTimeoutMs);
              const modelSignal =
                Number.isInteger(configuredTimeout) &&
                configuredTimeout >= 1000 &&
                configuredTimeout <= 120000
                  ? AbortSignal.any([input.signal, AbortSignal.timeout(configuredTimeout)])
                  : input.signal;
              const result = await options.model({
                ...request,
                signal: modelSignal,
                beforeDispatch: input.assertCurrent,
                beforeInferenceDispatch: input.assertCurrent
              });
              await input.assertCurrent();
              return {
                role: 'assistant',
                content: result.content ?? null,
                ...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
                ...(result.toolCalls?.length
                  ? {
                      tool_calls: result.toolCalls.map((c) => ({
                        id: c.id,
                        type: 'function',
                        function: { name: c.name, arguments: c.arguments }
                      }))
                    }
                  : {})
              };
            }
            if (operation === 'network.request') {
              return readNetwork(value);
            }
            if (operation === 'artifacts.write') {
              const artifact = z
                .strictObject({
                  name: z
                    .string()
                    .min(1)
                    .max(200)
                    .refine(
                      (value) =>
                        !value.includes('/') &&
                        !value.includes('\\') &&
                        !Array.from(value).some((c) => c.charCodeAt(0) < 32)
                    ),
                  mime: artifactMime,
                  body: z
                    .string()
                    .min(1)
                    .max(86000000)
                    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
                })
                .parse(value);
              if (++artifactCalls > 16) throw new Error('app_host_artifact_budget_exhausted');
              const data = Buffer.from(artifact.body, 'base64');
              artifactBytes += data.length;
              if (
                !data.length ||
                artifactBytes > 80000000 ||
                data.length >
                  (artifact.mime === 'video/mp4'
                    ? 64000000
                    : artifact.mime.startsWith('audio/')
                      ? 16000000
                      : 4000000) ||
                ((artifact.mime === 'video/mp4' || artifact.mime === 'audio/mp4') &&
                  data.subarray(4, 8).toString() !== 'ftyp') ||
                (artifact.mime === 'application/pdf' &&
                  !data.subarray(0, 5).equals(Buffer.from('%PDF-'))) ||
                (artifact.mime === 'audio/ogg' &&
                  !data.subarray(0, 4).equals(Buffer.from('OggS'))) ||
                (artifact.mime === 'audio/wav' &&
                  (data.toString('ascii', 0, 4) !== 'RIFF' ||
                    data.toString('ascii', 8, 12) !== 'WAVE')) ||
                (artifact.mime === 'audio/mpeg' &&
                  !(
                    data.toString('ascii', 0, 3) === 'ID3' ||
                    (data[0] === 0xff && ((data[1] ?? 0) & 0xe0) === 0xe0)
                  )) ||
                data.toString('base64') !== artifact.body
              )
                throw new Error('app_host_artifact_invalid');
              const result = await options.publish({
                name: artifact.name,
                mime: artifact.mime,
                data
              });
              published.set(result.id, {
                name: artifact.name,
                mime: artifact.mime,
                size: data.length,
                ...(artifact.mime === 'text/markdown' && data.length <= 100000
                  ? { markdown: data.toString('utf8') }
                  : {})
              });
              return result;
            }
            throw new Error('app_host_capability_unavailable');
          })
          .catch((error) => {
            options.onError?.(operation, error);
            throw error;
          });
      } finally {
        options.onOperation?.(operation, 'end', Math.round(performance.now() - started));
      }
    }
  };
}
