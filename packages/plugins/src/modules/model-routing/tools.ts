import { z } from 'zod';
import {
  createEmbeddingClient,
  type EmbeddingRequest,
  type NativeModelCall
} from '@keeco/model-gateway';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import { modelMediaFileFields, type ModelMediaRequest } from './media-operations.js';
import { modelOperationIds } from './tool-contract.js';

export interface ModelToolOwners {
  call: NativeModelCall;
  media?(
    run: RunRecord,
    input: ModelMediaRequest,
    signal?: AbortSignal,
    dispatch?: Parameters<BuiltinToolContribution['run']>[3]
  ): Promise<Record<string, unknown>>;
}

export function modelToolContributions(
  resolve: () => ModelToolOwners | null
): BuiltinToolContribution[] {
  return [
    {
      id: modelOperationIds.media,
      display: {
        provider: { zh: 'KeeCo 模型路由', en: 'KeeCo Model Routing' },
        operation: { zh: '生成和处理多媒体', en: 'Generate and process media' },
        summary: {
          zh: '使用已获准的模型生成图片、处理语音或完成其他媒体任务。',
          en: 'Generate images, process speech, and perform other authorized media tasks.'
        }
      },
      sideEffect: 'external-unknown',
      description:
        "Call an authorized media model. For video.generations, create with prompt, seconds, size and requestKey. Use jobId to get or cancel. Seedance accepts owned firstFrame and lastFrame attachments and returnLastFrame. For ark.audio.generations, use prompt or Ark content. Owned inputs can use reference_audio, separate_audio or reference_image. Request video and subtitles with include. Use owned files for multipart file, image and mask inputs. To speak text aloud, pick the protocol the model actually uses and pass that protocol's parameter names. volcengine.tts-3.http or volcengine.tts.http take exactly text and voice (a Volcengine speaker id such as zh_female_vv_uranus_bigtts) and model may be left empty, in which case the host picks the person's Volcengine speech model. openai.audio.speech takes input (the text), voice and optionally response_format and speed. Model may be the model's upstream name as shown in its details or its catalog id, never a protocol name.",
      schema: z.strictObject({
        model: z.string(),
        protocol: z.enum([
          'openai.images.generations',
          'openai.images.edits',
          'openai.images.variations',
          'openai.audio.speech',
          'ark.audio.generations',
          'volcengine.tts.http',
          'volcengine.tts-3.http',
          'openai.audio.transcriptions',
          'openai.audio.translations',
          'cohere.rerank',
          'video.generations'
        ]),
        parameters: z.record(z.string(), z.unknown()),
        files: z
          .array(
            z.strictObject({
              field: z.enum(modelMediaFileFields),
              attachmentId: z.string().min(1),
              digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
              mediaType: z.string().min(1)
            })
          )
          .optional()
      }),
      async run(input, run, signal, dispatch) {
        sessionToolContext(run, dispatch);
        const owners = resolve();
        if (!owners?.media) throw new Error('media_gateway_unavailable');
        return owners.media(run, input as unknown as ModelMediaRequest, signal, dispatch);
      }
    },
    {
      id: modelOperationIds.embed,
      display: {
        provider: { zh: 'KeeCo 模型路由', en: 'KeeCo Model Routing' },
        operation: { zh: '使用向量模型', en: 'Use an embedding model' },
        summary: {
          zh: '调用你已获准的模型，将内容转换为用于检索和比较的向量。',
          en: 'Convert content to vectors for retrieval and comparison with an authorized model.'
        }
      },
      sideEffect: 'none',
      description:
        'Generate text or multimodal embeddings with an explicitly selected, authorized embedding model. Structured input is an array of text/media items; a multimodal item with content fuses its parts into one vector. Media sources use HTTPS URLs or bounded base64 for indexing, retrieval or vector comparison. Requires a separate embedding route; never replaces the agent conversation model. Returns indexed vectors and provider-reported usage.',
      schema: z.strictObject({
        model: z.string().min(1),
        input: z.union([
          z.string().min(1),
          z.array(z.string().min(1)).min(1),
          z.array(z.number().int().nonnegative()).min(1),
          z.array(z.array(z.number().int().nonnegative()).min(1)).min(1),
          z
            .array(
              z.union([
                z.strictObject({ type: z.literal('text'), text: z.string() }),
                z.strictObject({
                  type: z.enum(['image', 'audio', 'video', 'document']),
                  source: z.union([
                    z.strictObject({ type: z.literal('url'), url: z.string().url() }),
                    z.strictObject({
                      type: z.literal('base64'),
                      media_type: z.string(),
                      data: z.string()
                    })
                  ])
                }),
                z.strictObject({
                  type: z.literal('multimodal'),
                  content: z.array(z.record(z.string(), z.unknown())).min(1).max(32)
                })
              ])
            )
            .min(1)
            .max(32)
        ]),
        task: z
          .enum([
            'retrieval.query',
            'retrieval.passage',
            'classification',
            'clustering',
            'semantic_similarity'
          ])
          .optional(),
        dimensions: z.number().int().positive().optional(),
        encodingFormat: z.enum(['float', 'base64']).optional()
      }),
      async run(input, run, signal, dispatch) {
        sessionToolContext(run, dispatch);
        const owners = resolve();
        if (!owners?.call) throw new Error('embedding_gateway_unavailable');
        const { model, ...request } = input as unknown as { model: string } & EmbeddingRequest;
        const principal = run.input.principal;
        if (!principal || principal.subject.kind !== 'user')
          throw new Error('embedding_user_required');
        return {
          ...(await createEmbeddingClient(owners.call, {
            tenantId: principal.tenantId,
            userId: principal.subject.id,
            ...(principal.accountAuthentication
              ? { accountAuthentication: principal.accountAuthentication }
              : {}),
            modelIdentifier: model
          }).embed({ ...request, ...(signal ? { signal } : {}) }))
        };
      }
    }
  ];
}
