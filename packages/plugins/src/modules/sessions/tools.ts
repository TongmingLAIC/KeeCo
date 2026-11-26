import { sessionPlanTools, type SessionPlanHost } from './execute-plan.js';
import { meetingToolContributions } from '../meeting/tools.js';
import { z } from 'zod';
import { delegationSourceSchema, type RevisionTasks } from './revision-tasks.js';
import { isDeepStrictEqual } from 'node:util';
import type {
  DriverState,
  RunHistorySource,
  RunRecord,
  RunToolEvidence,
  SessionToolEvidence
} from '@keeco/agent-runtime';
import {
  isOfficeCatalog,
  remoteRunContinuationTaskPrompt,
  historyContentDigest,
  legacyToolEvidence,
  nativeToolEvidence,
  runDeadlineAt
} from '@keeco/agent-runtime';
import {
  sessionSurfaceSchema,
  intentSuggestionSchema,
  sessionGoalCompletionReportSchema,
  sessionTaskHandoffSchema
} from '@keeco/contracts';
import { INTENT_GUIDANCE, type IntentRouterService } from '@keeco/intent-router';
import { type GenuiService, sessionA2uiToolGuidance } from '@keeco/genui';
import type { EmbeddingRequest, EmbeddingResponse } from '@keeco/model-gateway';
import type { SessionDelegation, SessionResources, SessionTitles } from '@keeco/session';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import { capabilityDiscoveryTool, productCatalogTool } from './capability-discovery.js';
import { goalCompletionEvidence } from './goal-completion-evidence.js';
import { defaultEvidenceCharacters, evidencePage } from './evidence-page.js';
import { validateAgentResultIndex } from './result-index.js';
import { toolEvidenceOwner, toolFailureReadbackSupported } from './failure-readback.js';
import { type MeetingEvidencePage, type MeetingEvidenceQuery } from '../meeting/service.js';

/**
 * `agent.*` and `session.*`: the shared operations of the session runtime.
 * Identity, permissions, results and retries stay ledger-owned; the module
 * only declares the model-facing surface and delegates through host ports.
 */

export interface SessionMediaRequest {
  model: string;
  protocol:
    | 'openai.images.generations'
    | 'openai.images.edits'
    | 'openai.images.variations'
    | 'openai.audio.speech'
    | 'openai.audio.transcriptions'
    | 'openai.audio.translations'
    | 'video.generations'
    | 'cohere.rerank';
  parameters: Record<string, unknown>;
  files?: Array<{
    field: 'file' | 'image' | 'image[]' | 'mask';
    attachmentId: string;
    digest: string;
    mediaType: string;
  }>;
}

export interface SessionAttachmentRequest {
  attachmentId: string;
  digest: string;
  mode: 'structure' | 'pages';
  target?: Record<string, unknown>;
  fromPage?: number;
  count?: number;
}

/** The run ledger surface `agent.plan` and `agent.result` read. */
export interface SessionLedgerPort {
  listNativeDiscoveredTools?(runId: string): Promise<string[]>;
  listCalls(
    runId: string,
    statuses?: string[],
    filter?: unknown
  ): Promise<
    Array<{
      id: string;
      kind: string;
      capabilityId: string;
      input: Record<string, unknown>;
      result: Record<string, unknown> | null;
      createdAt: Date;
    }>
  >;
  listNativeToolResults?(runId: string): Promise<
    Array<{
      callId: string;
      tool: string;
      arguments: Record<string, unknown>;
      value: unknown;
      recordedAt: Date;
    }>
  >;
  readToolEvidence?(runId: string, callId: string): Promise<RunToolEvidence | null>;
  readNativeToolFailure?(runId: string, callId: string): Promise<RunToolEvidence | null>;
}

export interface SessionRuntimeHost {
  planRuntime?: SessionPlanHost;
  revisionTasks?: RevisionTasks;
  meetingTask?: {
    next(
      run: RunRecord,
      after: number,
      signal: AbortSignal,
      callId: string
    ): Promise<Record<string, unknown>>;
    update(
      run: RunRecord,
      input: import('../meeting/service.js').MeetingUpdate,
      signal: AbortSignal,
      callId: string,
      native?: import('@keeco/contracts').NativeToolDispatchReference
    ): Promise<Record<string, unknown>>;
  };
  meetingEvidence?(
    run: RunRecord,
    query: MeetingEvidenceQuery,
    signal?: AbortSignal,
    callId?: string
  ): Promise<MeetingEvidencePage>;
  genui: GenuiService;
  intentRouter?: IntentRouterService;
  remoteDelegation?: {
    identifier(run: RunRecord, commandKey: string): Promise<string>;
    continuation?(
      run: RunRecord,
      input: { runId: string; target: string; sourceGrantId: string; delegationId: string }
    ): Promise<import('@keeco/agent-runtime').RemoteRunContinuationRef>;
    targets(run: RunRecord): Promise<unknown[]>;
    deadline(run: RunRecord, target: string): Promise<number>;
    reconcile(run: RunRecord): Promise<void>;
    cancel(run: RunRecord, delegationId: string): Promise<unknown>;
    prepare?(run: RunRecord, target: string, key: string, materials: unknown): Promise<unknown>;
    exchange?(
      run: RunRecord,
      delegationId: string,
      action: 'events' | 'respond',
      input: Record<string, unknown>
    ): Promise<unknown>;
  };
  delegations: SessionDelegation;
  resources: SessionResources;
  titles?: Pick<SessionTitles, 'rename'>;
  media?(
    run: RunRecord,
    request: SessionMediaRequest,
    signal?: AbortSignal,
    dispatch?: Parameters<BuiltinToolContribution['run']>[3]
  ): Promise<Record<string, unknown>>;
  embeddings?(run: RunRecord, model: string, request: EmbeddingRequest): Promise<EmbeddingResponse>;
  attachments?(
    run: RunRecord,
    input: SessionAttachmentRequest,
    signal?: AbortSignal,
    dispatch?: Parameters<BuiltinToolContribution['run']>[3]
  ): Promise<Record<string, unknown>>;
  evidence?: {
    read(
      run: RunHistorySource,
      reference: string,
      digest: string,
      signal?: AbortSignal
    ): Promise<SessionToolEvidence>;
  };
}

/** The capability catalogue `tools.load` searches. */
export type CapabilityCatalogPort = import('./capability-discovery.js').CapabilityDiscoveryCatalog;

const empty = z.strictObject({});

function contextOf(
  resolve: () => SessionRuntimeHost | null,
  run: RunRecord,
  dispatch?: { readonly callId: string }
) {
  const ctx = sessionToolContext(run, dispatch);
  const owners = resolve();
  if (!owners) throw new Error('session_tool_context_required');
  return { owners, ctx };
}

export const sessionAttachmentReadSchema = z.strictObject({
  attachmentId: z.string().min(1),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  mode: z.enum(['structure', 'pages']).default('structure'),
  target: z.record(z.string(), z.unknown()).optional(),
  fromPage: z.number().int().min(1).optional(),
  count: z.number().int().min(1).max(4).optional()
});

/**
 * `session.prompt`, `intent.suggest`, `session.continuation`, the model and
 * attachment reads, evidence and resource access, and the title entry.
 * `interactions` is spliced at its historical position in the list.
 */
export function sessionRuntimeTools(options: {
  resolve: () => SessionRuntimeHost | null;
  interactions: BuiltinToolContribution[];
}): BuiltinToolContribution[] {
  const { resolve } = options;
  const publishPrompt: BuiltinToolContribution['run'] = async (input, run, _signal, dispatch) => {
    const { owners, ctx } = contextOf(resolve, run, dispatch);
    const result = await owners.genui.interactions.ask(ctx.scope, ctx.actor, ctx.sessionId, {
      sourceKey: ctx.key,
      question: input['question'] as string,
      options: input['choices'] as string[],
      askedByRun: run.id,
      blocking: 'none',
      responseMode: 'respond'
    });
    return {
      questionId: result.question.questionId,
      question: result.question.question,
      published: true,
      replyGuidance:
        'The question is visible. Greet naturally or continue the topic briefly; do not repeat the question or announce a card. Wait for the human response before learning preferences.'
    };
  };
  const publishSuggestion: BuiltinToolContribution['run'] = async (
    input,
    run,
    _signal,
    dispatch
  ) => {
    const { owners, ctx } = contextOf(resolve, run, dispatch);
    if (!owners.intentRouter) throw new Error('intent_router_unavailable');
    const suggestion = await owners.intentRouter.suggest(
      { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
      ctx.sessionId,
      ctx.callId,
      input,
      run.input.sessionContext!.sourceInputSeq
    );
    const published = await owners.genui.publish(ctx.scope, ctx.actor, ctx.sessionId, {
      sourceCallId: ctx.callId,
      rendererKey: 'intent.suggestion.v1',
      components: [{ component: 'intent_suggestion', suggestionId: suggestion.id }]
    });
    if (published.outcome === 'refused') throw new Error(published.message);
    return {
      suggestionId: suggestion.id,
      candidates: suggestion.candidates,
      published: true,
      note: '建议已展示，尚未创建、跳转或发送。用户点击后才执行；没有匹配项时请澄清。不要另造链接或声称已经开始工作。'
    };
  };
  return [
    ...meetingToolContributions(resolve),
    ...sessionPlanTools(resolve),
    {
      id: 'session.prompt',
      sideEffect: 'idempotent',
      description:
        'Offer one purposeful question through the shared Session question ledger. Learn something that will concretely improve future assistance: work or creative direction, a current goal, an interest the user wants to pursue, or habits and preferences affecting collaboration. Before asking, consider how the answer changes a future task, depth, format or pace. Do not collect generic personal facts or hobby lists merely to fill a profile. With little context, start from what the user is working on or wants to move forward. Life interests are valid agent-use scenarios too. Use proactively, including a first greeting. Generate one question and 2–5 concise contextual options; free text and skip are automatic. Do not ask known or declined questions, request unnecessary sensitive data, or issue successive cards after every answer. Publishing does not save memory; only the user response can inform later memory judgment. After success, speak naturally without announcing card creation or repeating the question.',
      schema: z.strictObject({
        question: z.string().trim().min(3).max(160),
        choices: z.array(z.string().trim().min(1).max(40)).min(2).max(5)
      }),
      run: publishPrompt
    },
    {
      id: 'intent.suggest',
      sideEffect: 'idempotent',
      description: INTENT_GUIDANCE,
      schema: intentSuggestionSchema,
      run: publishSuggestion
    },
    {
      id: 'session.continuation',
      sideEffect: 'idempotent',
      description:
        'Compatibility entry for existing bindings. Prefer intent.suggest. Search authorized conversations and publish a clickable suggestion; never create or navigate automatically.',
      schema: z.strictObject({
        query: z.string().trim().min(1).max(120),
        summary: z.string().trim().min(1).max(2000)
      }),
      async run(input, run, signal, dispatch) {
        return publishSuggestion(
          { kind: 'open_session', query: input['query'], summary: input['summary'] },
          run,
          signal,
          dispatch
        );
      }
    },
    {
      id: 'session.model.media',
      sideEffect: 'external-unknown',
      description:
        'Call an explicitly selected authorized media model: image generation/editing, speech, transcription/translation, rerank, or durable video jobs. For video.generations use parameters.action=create with prompt, seconds, size and a stable requestKey; action=get or cancel uses jobId. Keep the returned job ID and poll it; do not resubmit pending/unknown jobs. Use provider-native JSON parameters and owned attachment references for multipart file/image/mask fields. Generated binary media returns durable attachment references. Never replaces the conversation model. A failed uncertain generation must not be blindly repeated.',
      schema: z.strictObject({
        model: z.string().min(1),
        protocol: z.enum([
          'openai.images.generations',
          'openai.images.edits',
          'openai.images.variations',
          'openai.audio.speech',
          'openai.audio.transcriptions',
          'openai.audio.translations',
          'cohere.rerank',
          'video.generations'
        ]),
        parameters: z.record(z.string(), z.unknown()),
        files: z
          .array(
            z.strictObject({
              field: z.enum(['file', 'image', 'image[]', 'mask']),
              attachmentId: z.string().min(1),
              digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
              mediaType: z.string().min(1)
            })
          )
          .optional()
      }),
      async run(input, run, signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.media) throw new Error('media_gateway_unavailable');
        return owners.media(run, input as unknown as SessionMediaRequest, signal, dispatch);
      }
    },
    {
      id: 'session.model.embed',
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
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.embeddings) throw new Error('embedding_gateway_unavailable');
        const { model, ...request } = input as unknown as { model: string } & EmbeddingRequest;
        return {
          ...(await owners.embeddings(run, model, { ...request, ...(signal ? { signal } : {}) }))
        };
      }
    },
    {
      id: 'session.attachment.read',
      sideEffect: 'none',
      description:
        'Read an authorized attachment at its exact content digest. structure returns Document/Office blocks, cells, page scope and coverage. pages renders one to four PDF pages as images for visual reading of scans, layout and charts; nextPage identifies remaining pages. Use original attachmentId/contentDigest from the supplied attachment. Does not edit the document.',
      schema: sessionAttachmentReadSchema,
      async run(input, run, signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.attachments) throw new Error('attachment_reader_unavailable');
        return owners.attachments(
          run,
          input as unknown as SessionAttachmentRequest,
          signal,
          dispatch
        );
      }
    },
    {
      id: 'session.evidence.read',
      sideEffect: 'none',
      description:
        'Read the exact original historical Office or core-memory receipt (default) or invocation arguments (part=arguments). Reference and digest identify the original receipt; contentDigest optionally verifies the selected complete part. Use values from the history projection. Rechecks current Session and source access; memory must still match currently authorized materials and revisions. Read 4096 UTF-16 code units by default. Use nextOffset and contentDigest for the next page, or supply maxCharacters.',
      schema: z.strictObject({
        reference: z.string().min(1),
        part: z.enum(['receipt', 'arguments']).default('receipt'),
        contentDigest: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/)
          .optional(),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
        maxCharacters: z
          .number()
          .int()
          .positive()
          .max(Number.MAX_SAFE_INTEGER)
          .default(defaultEvidenceCharacters)
      }),
      async run(input, run, signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.evidence) throw new Error('session_evidence_unavailable');
        const evidence = await owners.evidence.read(
          run,
          String(input['reference']),
          String(input['digest']),
          signal
        );
        const part = input['part'] as 'receipt' | 'arguments';
        const original = part === 'arguments' ? evidence.arguments : evidence.content;
        const contentDigest = historyContentDigest(original);
        if (input['contentDigest'] !== undefined && input['contentDigest'] !== contentDigest)
          throw new Error('session_evidence_part_digest_mismatch');
        const page = evidencePage(original, input);
        return {
          reference: evidence.reference,
          digest: evidence.digest,
          part,
          contentDigest,
          content: page.content,
          offset: page.offset,
          offsetUnit: 'utf16-code-units',
          totalCharacters: page.totalCharacters,
          nextOffset: page.nextOffset
        };
      }
    },
    ...options.interactions,
    {
      id: 'session.targets',
      description:
        'Discover authorized remote execution targets for this run. Use the exact returned target and respect its execution limits and supported tools. Pairing alone grants no execution authority.',
      schema: empty,
      async run(_input, run, _signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        return { targets: (await owners.remoteDelegation?.targets(run)) ?? [] };
      }
    },
    {
      id: 'session.delegation.cancel',
      sideEffect: 'idempotent',
      description:
        'Request cancellation of a remote delegation owned by this run. A request is not proof that execution has stopped; read session.delegations for the durable outcome.',
      schema: z.strictObject({ delegationId: z.string().min(1).max(200) }),
      async run(input, run, _signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.remoteDelegation) throw new Error('remote_delegation_unavailable');
        return {
          result: await owners.remoteDelegation.cancel(run, input['delegationId'] as string)
        };
      }
    },
    {
      id: 'session.delegation.events',
      description:
        'Subscribe to the original target task events with a bounded long poll. Pass the returned cursor as after to resume, including after reconnect. Read pending approvals with their exact digest; event delivery does not prove task completion.',
      schema: z.strictObject({
        delegationId: z.string().min(1).max(200),
        after: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(50).default(20),
        waitMs: z.number().int().min(0).max(1000).default(1000)
      }),
      async run(input, run, _signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.remoteDelegation?.exchange) throw new Error('remote_delegation_unavailable');
        const { delegationId, ...query } = input;
        return {
          result: await owners.remoteDelegation.exchange(
            run,
            delegationId as string,
            'events',
            query
          )
        };
      }
    },
    {
      id: 'session.delegation.respond',
      sideEffect: 'external-unknown',
      description:
        'Respond to one exact pending remote tool approval under an explicit response grant. Use the callId and requestDigest returned by session.delegation.events. The existing approval flow governs this response; never invent a decision or broaden authority.',
      schema: z.strictObject({
        delegationId: z.string().min(1).max(200),
        callId: z.string().min(1).max(200),
        requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
        decision: z.enum(['approved', 'rejected'])
      }),
      async run(input, run, _signal, dispatch) {
        const { owners } = contextOf(resolve, run, dispatch);
        if (!owners.remoteDelegation?.exchange) throw new Error('remote_delegation_unavailable');
        const { delegationId, ...response } = input;
        return {
          result: await owners.remoteDelegation.exchange(
            run,
            delegationId as string,
            'respond',
            response
          )
        };
      }
    },
    {
      id: 'session.continue.remote',
      display: { provider: '设备协同', operation: '接续任务' },
      sideEffect: 'idempotent',
      description:
        'Explicitly continue an owned predecessor Run on one paired target using the original delegation ledger. Requires a source session content grant and a target task grant. Pause or stop active goals on the source session first; a goal schedule is not migrated by this operation. A live source is first canceled; retry after its original ledger confirms stopping. Unknown external calls block continuation. The source is sealed to this delegation; the target creates its own authorized Run. Never repeat historical tool effects or infer completion from cancellation. Does not migrate resource authority.',
      schema: z.strictObject({
        runId: z.uuidv7(),
        target: z.string().min(1).max(200),
        sourceGrantId: z.uuidv7()
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        const remote = owners.remoteDelegation;
        if (!remote?.continuation) throw new Error('run_continuation_unavailable');
        // Stable across later tool invocations/restarts; one predecessor can only seal to one order.
        const delegationId = await remote.identifier(run, `continue:${input.runId}`);
        let snapshot;
        try {
          snapshot = await remote.continuation(run, {
            runId: input.runId as string,
            target: input.target as string,
            sourceGrantId: input.sourceGrantId as string,
            delegationId
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'run_continuation_stop_pending')
            return { state: 'stopping', sourceRunId: input.runId };
          throw error;
        }

        const result = await owners.delegations.delegate(ctx.scope, ctx.actor, ctx.sessionId, {
          delegationId,
          parentRunId: run.id,
          taskPrompt: remoteRunContinuationTaskPrompt(snapshot),
          resultSchema: { type: 'string' },
          contextInputs: { sealedRunContinuation: snapshot },
          targetScope: input.target as string,
          targetDeadlineMs: snapshot.deadlineAt
        });
        if (result.outcome === 'refused') throw new Error(result.message);
        return {
          delegationId: result.delegation.id,
          state: result.delegation.state,
          childRunId: result.delegation.childRunId,
          sourceRunId: snapshot.sourceRunId,
          checkpointId: snapshot.checkpointId
        };
      }
    },
    {
      id: 'catalog.consult',
      sideEffect: 'idempotent',
      description:
        'Consult one installed skill or native agent advertised for this task. Pass only the material and question it needs. The local child uses the current model to answer with its verified instructions. It has no tools. Load catalog.result and use the returned consultationId to read the result. Use the ordinary selected-agent session for agents that must execute actions.',
      schema: z.strictObject({
        kind: z.enum(['skill', 'agent']),
        id: z.string().min(1).max(512),
        task: z.string().min(1).max(20000)
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        const target = run.binding?.catalogCandidates?.find(
          (c) => c.kind === input.kind && c.id === input.id
        );
        if (!target || run.parentRunId || run.binding?.agent || run.binding?.agentDebug)
          throw new Error('catalog_target_not_admitted');
        const outcome = await owners.delegations.delegate(ctx.scope, ctx.actor, ctx.sessionId, {
          delegationId: 'delegation:' + ctx.key,
          parentRunId: run.id,
          taskPrompt: String(input.task),
          catalogTarget: { id: target.id, kind: target.kind },
          resultSchema: { type: 'string' }
        });
        if (outcome.outcome === 'refused') throw new Error(outcome.message);
        return { consultationId: outcome.delegation.id, state: outcome.delegation.state };
      }
    },
    {
      id: 'session.delegate',
      sideEffect: 'idempotent',
      description:
        'Delegate a bounded subtask through the same execution ledger. Supply only the required context. The child inherits your sealed capabilities and cannot add permissions. Optional target names a registered remote target (cloud:<tenantId> or device:<id>); omit it to run the child locally. For local collaborative analysis of project files or Office documents, always declare sources (project-file path or office-document documentId) and/or dependsOn (logical delegation IDs). Read each original first with project.files.read or office.inspect. Put the role in task or context.role. Pass source contents through sources and dependsOn. This creates a read-only agent step with the exact source contents and upstream results as its inputs. Omit version to follow updates, or pin an exact version. For a long source, select an excerpt with range {offset,length} in UTF-16 characters per step. Reuse those IDs in session.delegations before writing the final deliverable; the host refreshes affected steps automatically.',
      schema: z.strictObject({
        task: z.string().min(1).max(20_000),
        sources: z.array(delegationSourceSchema).min(1).max(16).optional(),
        dependsOn: z.array(z.uuidv7()).min(1).max(16).optional(),
        context: z.record(z.string(), z.unknown()).optional(),
        resourceKeys: z.array(z.string().min(1).max(200)).max(32).optional(),
        // Opaque by contract: the tool forwards the string unchanged and never
        // interprets the vocabulary or proves the target exists — resolving a
        // target belongs to the delegating host's directory. Omitted = local.
        target: z.string().min(1).max(200).optional(),
        materials: z
          .array(z.strictObject({ grantId: z.uuidv7(), path: z.string().min(1).max(1000) }))
          .max(4)
          .optional()
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        if (input.sources || input.dependsOn) {
          if (!owners.revisionTasks) throw new Error('当前宿主尚未提供本机资料版本跟踪。');
          const context = z
            .strictObject({ role: z.string().max(1000).optional() })
            .safeParse(input.context ?? {});
          if (
            !context.success ||
            input.target ||
            (Array.isArray(input.materials) && input.materials.length) ||
            (Array.isArray(input.resourceKeys) && input.resourceKeys.length)
          )
            throw new Error(
              '请把职责写在 task，用 sources 或 dependsOn 传递资料，省略 context、target、resourceKeys 和 materials。'
            );
          return owners.revisionTasks.submit(run, ctx.callId, {
            task: context.data.role
              ? context.data.role + '\n' + String(input.task)
              : String(input.task),
            sources: z.array(delegationSourceSchema).parse(input.sources ?? []),
            dependsOn: z.array(z.uuidv7()).parse(input.dependsOn ?? [])
          });
        }
        // W5-N2: a remote order must carry a sealed hard deadline. Inherit
        // THIS run's own deadline — the same bound local child budgets already
        // get (`planChildBudget` uses min(parent, requested)). Never invent
        // one: an unbounded run forwards none, and the service refuses the
        // remote order truthfully. No model-facing deadline field: the child
        // can never outlive the run that delegated it.
        const target = input['target'] as string | undefined;
        const targetDeadlineMs =
          target === undefined
            ? null
            : owners.remoteDelegation
              ? await owners.remoteDelegation.deadline(run, target)
              : runDeadlineAt(run);
        if (input['materials'] && (!target || !owners.remoteDelegation?.prepare))
          throw new Error('remote_material_preparation_unavailable');
        const materials = input['materials']
          ? await owners.remoteDelegation!.prepare!(run, target!, ctx.key, input['materials'])
          : undefined;
        const result = await owners.delegations.delegate(ctx.scope, ctx.actor, ctx.sessionId, {
          delegationId:
            target && owners.remoteDelegation
              ? await owners.remoteDelegation.identifier(run, ctx.key)
              : `delegation:${ctx.key}`,
          ...(materials === undefined ? {} : { materials }),
          parentRunId: run.id,
          taskPrompt: input['task'] as string,
          resultSchema: { type: 'string' },
          ...(input['context']
            ? { contextInputs: input['context'] as Record<string, unknown> }
            : {}),
          ...(input['resourceKeys'] ? { resourceKeys: input['resourceKeys'] as string[] } : {}),
          // W5-N2: pass the caller's target through untouched. Omission keeps
          // the existing local call shape byte-for-byte.
          ...(target === undefined ? {} : { targetScope: target }),
          ...(targetDeadlineMs === null ? {} : { targetDeadlineMs })
        });
        if (result.outcome === 'refused') throw new Error(result.message);
        return {
          delegationId: result.delegation.id,
          state: result.delegation.state,
          childRunId: result.delegation.childRunId
        };
      }
    },
    {
      id: 'catalog.result',
      sideEffect: 'none',
      description:
        'Read the state and result of an exact consultation started by this task. Pass the consultationId returned by catalog.consult. Pending results are not complete.',
      // The existing delegation ledger supplies an opaque idempotent reference.
      schema: z.strictObject({ consultationId: z.string().min(1).max(512) }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        const record = await owners.delegations.readConsultation(
          ctx.scope,
          ctx.actor,
          ctx.sessionId,
          run.id,
          input.consultationId as string
        );
        if (!record) throw new Error('catalog_consultation_not_found');
        return {
          consultationId: record.id,
          state: record.state,
          result: record.result,
          resultValid: record.resultValid,
          failure: record.failure
        };
      }
    },
    {
      id: 'session.delegations',
      description:
        'Read task states and committed results delegated by your account in this conversation, including earlier runs after restart. Pending or unknown results are never treated as complete.',
      schema: z.strictObject({}),
      async run(_input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        await owners.remoteDelegation?.reconcile(run);
        const records = await owners.delegations.listForActor(ctx.scope, ctx.actor, ctx.sessionId);
        const revisions = await owners.revisionTasks?.results(run);
        return {
          delegations: [
            ...(revisions?.tasks ?? []),
            ...(records ?? [])
              .filter(
                (record) =>
                  record.createdByType === ctx.actor.type &&
                  record.createdById === ctx.actor.id &&
                  !revisions?.attempts.has(record.id)
              )
              .map((record) => ({
                id: record.id,
                state: record.state,
                result: record.result,
                resultValid: record.resultValid,
                failure: record.failure
              }))
          ]
        };
      }
    },
    {
      id: 'session.surface.publish',
      sideEffect: 'idempotent',
      description:
        sessionA2uiToolGuidance +
        'Publish a real structured interface in the conversation. For standard A2UI v0.9 use rendererKey "a2ui.v0.9" and components [{"component":"a2ui","jsonl":"..."}]. jsonl contains the original newline-separated A2UI messages: createSurface with catalogId https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json, then updateComponents with an id:"root" component, and optional updateDataModel. Every message includes version:"v0.9". Use the official basic catalog (Text, Row, Column, Card, Tabs, TextField, Button, etc.), not HTML or invented components. Example messages: {"version":"v0.9","createSurface":{"surfaceId":"summary","catalogId":"https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json"}} then {"version":"v0.9","updateComponents":{"surfaceId":"summary","components":[{"id":"root","component":"Text","text":"Actual content"}]}}. Components are a flat list: Column.children and Row.children are arrays of component ID strings, never nested component objects. TextField requires label and value; initialValue is not supported. Initialize bound values with updateDataModel. Button requires child pointing to a separate Text component, not label. Form example updateComponents.components: [{"id":"root","component":"Column","children":["entry","send"]},{"id":"entry","component":"TextField","label":"Message","value":{"path":"/message"}},{"id":"caption","component":"Text","text":"Send"},{"id":"send","component":"Button","child":"caption","action":{"event":{"name":"session.input","context":{"text":{"path":"/message"}}}}}]. Follow with {"version":"v0.9","updateDataModel":{"surfaceId":"summary","path":"/","value":{"message":"Initial text"}}}. Button action.event.name must match an admitted actions[].actionKey. session.input admits context {text:string} and submits that exact text to this conversation; use actions:[{actionKey:"session.input",label:"Send",ttlMs:900000}] when needed. Data binding uses {path:"/field"}. For charts use the KeeCo extension catalog urn:keeco:a2ui:catalog:session:v1 in createSurface. It includes the same basic components plus Chart; Chart is an application extension using the standard A2UI protocol, not a built-in basic component. Chart properties: type bar/line/pie/doughnut, optional title string, chartData array of {label:string,value:number} (max 1000), or chartData:{path:"/rows"} followed by updateDataModel with the actual rows. Example root: {"id":"root","component":"Chart","type":"bar","title":"Counts","chartData":{"path":"/rows"}}. Initialize /rows with [{"label":"A","value":2},{"label":"B","value":5}] only if those values were supplied. Negative values cannot be plotted as pie/doughnut. Arbitrary chart options and drillDown are unsupported. Legacy chart components support chartKind line/bar/pie with named series of numeric {x,y} points; these are project components, not A2UI basic catalog components. Publish only actual requested data; never invent measurements or claim a surface was saved before this tool succeeds.',
      schema: z.strictObject({
        rendererKey: z.string().min(1).max(200),
        components: sessionSurfaceSchema.shape.components,
        actions: z
          .array(
            z.strictObject({
              actionKey: z.string().min(1).max(200),
              label: z.string().min(1).max(100),
              ttlMs: z.number().int().min(1000).max(900_000)
            })
          )
          .max(16)
          .optional()
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        const result = await owners.genui.publish(ctx.scope, ctx.actor, ctx.sessionId, {
          sourceCallId: ctx.callId,
          rendererKey: input['rendererKey'] as string,
          components: input['components'] as Parameters<GenuiService['publish']>[3]['components'],
          ...(input['actions']
            ? { actions: input['actions'] as { actionKey: string; label: string; ttlMs: number }[] }
            : {})
        });
        if (result.outcome === 'refused') throw new Error(result.message);
        return { surfaceId: result.surface.surfaceId, dataRevision: result.surface.dataRevision };
      }
    },
    {
      id: 'session.resource.read',
      description:
        'Read a fixed resource version linked to this conversation. Text is paginated; binary Office content returns metadata and an exact next document read when available. Use that documentId and targetVersion with session.office inspect; do not read the current head or import another copy. Never infer content from a filename.',
      schema: z.strictObject({
        resourceId: z.string().min(1).max(200),
        versionRef: z.string().min(1).max(200),
        offset: z.number().int().min(0).max(64_000_000).optional()
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        const resourceId = input['resourceId'] as string;
        const versionRef = input['versionRef'] as string;
        const value = await owners.resources.read(
          ctx.scope,
          ctx.actor,
          ctx.sessionId,
          resourceId,
          versionRef
        );
        if (!value) throw new Error('resource_not_authorized');
        const binary = {
          resourceId,
          versionRef,
          digest: value.digest,
          contentLength: value.bytes.length,
          format: 'binary',
          requiresDocumentTool: true,
          ...(value.documentId && value.documentVersion
            ? {
                next: {
                  tool: 'session.office',
                  input: {
                    operation: 'inspect',
                    arguments: {
                      documentId: value.documentId,
                      targetVersion: value.documentVersion
                    }
                  }
                }
              }
            : {})
        };
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(value.bytes);
        } catch {
          return binary;
        }
        // eslint-disable-next-line no-control-regex -- binary sniffing is the point
        if (/[\u0000-\u0008\u000e-\u001f]/u.test(text)) return binary;
        const offset = (input['offset'] as number | undefined) ?? 0;
        return {
          resourceId,
          versionRef,
          digest: value.digest,
          format: 'text',
          offset,
          text: text.slice(offset, offset + 20_000),
          totalCharacters: text.length,
          nextOffset: offset + 20_000 < text.length ? offset + 20_000 : null
        };
      }
    },
    {
      id: 'session.resource.link',
      sideEffect: 'idempotent',
      description:
        'Bind an existing readable fixed resource version to this conversation. Bytes and version ids must already exist in the document or artifact owner.',
      schema: z.strictObject({
        resourceId: z.string().min(1).max(200),
        versionRef: z.string().min(1).max(200),
        relation: z.enum(['working_set', 'artifact_delivery'])
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        const result = await owners.resources.link(ctx.scope, ctx.actor, ctx.sessionId, {
          linkId: `resource:${ctx.key}`,
          resourceId: input['resourceId'] as string,
          versionRef: input['versionRef'] as string,
          relation: input['relation'] as 'working_set' | 'artifact_delivery',
          sourceRef: `call:${ctx.callId}`,
          audience: 'members',
          sourceInputSeq: run.input.sessionContext!.sourceInputSeq,
          ...(run.input.sessionContext!.answeringInputSeq
            ? { answeringInputSeq: run.input.sessionContext!.answeringInputSeq }
            : {})
        });
        if (result.outcome === 'refused') throw new Error(result.message);
        return { link: result.link };
      }
    },
    {
      id: 'session.title',
      sideEffect: 'idempotent',
      description:
        'Automatic-title compatibility tool for this conversation. For an authorized rename request, prefer session.update with the current session ID and revision. This compatibility entry never overrides a human-chosen or delegated title. Ordinary conversations are titled automatically, so do not call it without a relevant title task. Write in the user’s language; call at most once per request and continue with the actual work.',
      schema: z.strictObject({
        title: z.string().min(1).max(200)
      }),
      async run(input, run, _signal, dispatch) {
        const { owners, ctx } = contextOf(resolve, run, dispatch);
        if (!owners.titles) throw new Error('session_title_unavailable');
        const result = await owners.titles.rename(ctx.scope, ctx.actor, ctx.sessionId, {
          title: input['title'] as string,
          // A model-supplied mode is not evidence of a user rename request.
          source: 'auto',
          eventId: ctx.key
        });
        if (result.outcome === 'refused') throw new Error(result.message);
        return {
          applied: result.outcome === 'renamed',
          title: result.session.title,
          ...(result.outcome === 'kept' ? { reason: result.reason } : {}),
          ...(result.outcome === 'revision_conflict' ? { reason: 'changed_concurrently' } : {})
        };
      }
    }
  ];
}

/** `tools.load`, `agent.plan`, `agent.finish`, `agent.result`. */
export function agentRuntimeTools(options: {
  beforeFinish?(run: RunRecord): Promise<void>;
  store: SessionLedgerPort;
  catalog: CapabilityCatalogPort;
  moduleForCapability?: (id: string) => string | undefined;
  goalCompletionPreflight?: (
    run: RunRecord,
    report: import('@keeco/contracts').SessionGoalCompletionReport,
    signal?: AbortSignal
  ) => Promise<void>;
  /** Lazy: the host resolves the authorizer at call time, never at wiring time. */
  officeRunEvidence?: () => {
    authorize(run: RunRecord, evidence: RunToolEvidence, signal?: AbortSignal): Promise<void>;
  } | null;
  /** Session owner rechecks sealed history, membership and the original resource authority. */
  historicalResult?: (
    run: RunRecord,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<Record<string, unknown> | null>;
  memoryEvidence?: (
    run: RunRecord,
    evidence: RunToolEvidence,
    signal?: AbortSignal
  ) => Promise<void>;
  meetingEvidence?: (
    run: RunRecord,
    evidence: RunToolEvidence,
    signal?: AbortSignal
  ) => Promise<void>;
}): BuiltinToolContribution[] {
  const { store } = options;
  const nativePlan = async (runId: string) => {
    const latest = ((await store.listNativeToolResults?.(runId)) ?? [])
      .filter((call) => {
        if (call.tool === 'agent.plan') return Array.isArray(call.arguments['steps']);
        if (call.tool !== 'agent.finish' || !call.value || typeof call.value !== 'object')
          return false;
        const value = call.value as { status?: unknown; steps?: unknown };
        return value.status === 'completed' && Array.isArray(value.steps);
      })
      .sort(
        (a, b) =>
          b.recordedAt.getTime() - a.recordedAt.getTime() || b.callId.localeCompare(a.callId)
      )[0];
    if (!latest) return undefined;
    return z
      .object({
        steps: z
          .array(
            z.strictObject({
              text: z.string().min(1).max(1000),
              status: z.enum(['pending', 'in_progress', 'completed'])
            })
          )
          .min(1)
          .max(50)
      })
      .parse(latest.value).steps;
  };
  const authorizeEvidence = async (
    run: RunRecord,
    evidence: RunToolEvidence,
    signal?: AbortSignal
  ) => {
    const owner = toolEvidenceOwner(evidence.tool);
    if (owner === 'office') {
      const authorizer = options.officeRunEvidence?.();
      if (!authorizer) throw new Error('office_run_evidence_unavailable');
      await authorizer.authorize(run, evidence, signal);
    }
    if (owner === 'memory') {
      if (!options.memoryEvidence) throw new Error('core_memory_evidence_unavailable');
      await options.memoryEvidence(run, evidence, signal);
    }
    if (owner === 'meeting') {
      if (!options.meetingEvidence) throw new Error('meeting_evidence_unavailable');
      await options.meetingEvidence(run, evidence, signal);
    }
    signal?.throwIfAborted();
  };
  return [
    productCatalogTool(options.catalog),
    capabilityDiscoveryTool(
      options.catalog,
      (runId) => store.listNativeDiscoveredTools?.(runId),
      options.moduleForCapability
    ),
    {
      id: 'agent.plan',
      description:
        "Record an explicitly requested plan or track work with independently verifiable milestones. A lookup and verification of its receipt form one action; perform it directly. If the user continues earlier work, reuse its verified progress from history; an unrelated request needs its own plan. If the user explicitly narrows this turn or defers earlier work, keep only the currently requested work in this run's plan and preserve deferred work in the final reply as future work, never as completed steps. Do not treat user-deferred work as a blocker to the current request. Batch plan updates with independent work calls in the same response instead of using a separate planning round. Mark a step in_progress when starting it and completed only after observing its successful result, never alongside the work being claimed complete. Keep at most one step in_progress. Update when a step changes, is verified complete, or new evidence changes the plan. Continue authorized work within the active step without repeating an unchanged plan before every tool call. Advance steps as work progresses rather than closing the whole plan only at the end; failed or refused operations are not completed work. Omit steps to read this run's latest plan only when it is absent from context. Plans survive process restarts in this run.",
      schema: z.strictObject({
        steps: z
          .array(
            z.strictObject({
              text: z.string().min(1).max(1000),
              status: z.enum(['pending', 'in_progress', 'completed'])
            })
          )
          .min(1)
          .max(50)
          .refine((steps) => steps.filter((step) => step.status === 'in_progress').length <= 1, {
            message: 'Work through one in_progress plan step at a time.'
          })
          .optional()
      }),
      async run(input, run) {
        if (input['steps']) return { steps: input['steps'] };
        const steps = await nativePlan(run.id);
        if (steps) return { steps };
        const calls = (await store.listCalls(run.id, ['succeeded'])).filter(
          (call) => call.capabilityId === 'agent.plan' && call.result?.['steps']
        );
        // 'round' is host-injected bookkeeping on historical records (a reserved
        // key, never model vocabulary); createdAt and the UUIDv7 id keep the
        // same chronological order for modern records without it.
        calls.sort(
          (a, b) =>
            Number(b.input['round']) - Number(a.input['round']) ||
            b.createdAt.getTime() - a.createdAt.getTime() ||
            b.id.localeCompare(a.id)
        );
        return { steps: calls[0]?.result?.['steps'] ?? [] };
      }
    },
    {
      id: 'agent.finish',
      description:
        'Finalize this request only after performing and verifying the authorized work. Call after observing all work results. It may share a round only with one final agent.plan update whose steps are all verified completed; put that update before agent.finish so it is recorded first. Never batch finalization with actual work. Write the final answer once, in summary, without an accompanying assistant reply. Ordinary chat and simple answers without a plan may end directly without this tool. Preserve the requested length and format. Do not repeat old memory-save confirmations or claim an earlier action occurred in this turn. Use completed for finished work, or blocked to report concrete unresolved work honestly. Use session.question to request missing user input. When observed receipts already verify remaining plan steps, pass their zero-based completedStepIndexes here to record completion together with the final answer, avoiding a separate plan-only round. This can include delivering the final reply itself. Never include unperformed work; unfinished steps still block completed status. For an automatic goal continuation, this finishes only the current turn. Supply goalCompletion ONLY when the ENTIRE original objective is achieved: copy its exact objective, audit every requirement in criteria, and cite original work call IDs from this run for each requirement. Discover actual source call IDs with agent.result part=index; execution record IDs, file IDs and invented IDs are not call IDs. Copy the exact objective without shortening it. For a whole-file review proved by attachment tool receipts, set wholeAttachment on that criterion and cite the covering reads. Each criterion defaults to purpose=verification and requires successful results. Use purpose=observation only for a recorded historical fact, such as a reproduced failure or canceled command; it does not prove a fix. A fix-and-test goal needs separate verification criteria citing current passing results. Re-read or verify prior work if necessary. Never narrow the goal to this turn, count exhaustion as completion, or cite plan/discovery/readback receipts as proof. Omit goalCompletion if any required work remains; the goal continues in its next round. To hand unfinished work back for a different mode instead of only describing it in the summary, pass handoff.',
      schema: z
        .strictObject({
          status: z.enum(['completed', 'blocked']),
          summary: z
            .string()
            .min(1)
            .describe(
              'The final answer. Required unless reuseCheckpointReply is true; never send an empty summary.'
            )
            .optional(),
          reuseCheckpointReply: z.literal(true).optional(),
          completedStepIndexes: z.array(z.number().int().min(0).max(49)).max(50).optional(),
          handoff: sessionTaskHandoffSchema
            .describe(
              'Propose how the top level should carry the task when this turn should not simply continue it. plan: an approach must be approved before anything changes, such as several coupled changes, unclear requirements, or risky and irreversible steps; propose instead of starting to change things. goal: the work needs sustained progress across turns or must wait for results over time; the person confirms every goal. execute: an approach was agreed in conversation and the work should now be done. Never propose for finished ordinary work, a simple answer, or to skip verification. Omit it in plan mode and in automatic goal continuations; a goal round that needs a different approach ends blocked. task restates the whole task on its own, because it becomes the next turn: goal, scope and constraints, with no reference to this reply. reason is one sentence for the person. A proposal grants no capability, permission or resource. status still describes the work of this turn.'
            )
            .optional(),
          goalCompletion: sessionGoalCompletionReportSchema
            .describe(
              'Only for a server-authorized automatic goal continuation. Omit this field for ordinary user requests, including multi-step tasks and document creation. A task description is not an authorized goal. For goal work, use the exact authorized objective and actual source call IDs from agent.result part=index; callIds is an array, never a string or invented tool-name label.'
            )
            .optional()
        })
        .superRefine((value, ctx) => {
          // Mirrors the runtime finish_summary_required refusal: the summary must
          // exist and read as non-blank after trimming.
          if (value.summary === undefined && value.reuseCheckpointReply !== true)
            ctx.addIssue({
              code: 'custom',
              path: ['summary'],
              message:
                'Supply summary with the final answer, or set reuseCheckpointReply=true to reuse the checkpoint reply.'
            });
          else if (value.summary !== undefined && !value.summary.trim())
            ctx.addIssue({
              code: 'custom',
              path: ['summary'],
              message: 'summary must not be blank.'
            });
        }),
      async run(input, run, signal) {
        if (input.status === 'completed') await options.beforeFinish?.(run);
        const state = run.driverState as {
          plan?: { text: string; status: string }[];
          pendingTools?: { name: string; arguments?: string }[];
        } | null;
        if (
          state?.pendingTools &&
          (state.pendingTools.filter((tool) => tool.name === 'agent.finish').length !== 1 ||
            state.pendingTools.filter((tool) => tool.name === 'agent.plan').length > 1 ||
            state.pendingTools.some((tool) => !['agent.finish', 'agent.plan'].includes(tool.name)))
        )
          throw new Error(
            'Observe work results before finalizing; only a final plan update may share this round.'
          );
        let currentPlan = state?.plan ?? (await nativePlan(run.id));
        const finalPlan = state?.pendingTools?.find((tool) => tool.name === 'agent.plan');
        if (finalPlan) {
          const parsed = JSON.parse(finalPlan.arguments ?? '{}') as { steps?: unknown };
          if (
            !Array.isArray(parsed.steps) ||
            parsed.steps.length === 0 ||
            !parsed.steps.every(
              (step) => step && typeof step.text === 'string' && step.status === 'completed'
            )
          )
            throw new Error(
              'A plan update sharing the finalization round must record verified completed steps.'
            );
          currentPlan = parsed.steps as { text: string; status: string }[];
        }
        const indexes = input['completedStepIndexes'] as number[] | undefined;
        if (
          indexes?.length &&
          (input['status'] !== 'completed' ||
            !currentPlan ||
            indexes.some((index) => index >= currentPlan!.length))
        )
          throw new Error(
            'completedStepIndexes must reference verified steps in the current plan.'
          );
        const steps = currentPlan?.map((step, index) =>
          indexes?.includes(index) ? { ...step, status: 'completed' } : step
        );
        if (input['status'] === 'completed' && steps?.some((step) => step.status !== 'completed'))
          throw new Error(
            'Complete and verify the remaining plan steps before finalizing. If the user explicitly deferred those steps, update the plan to the current requested scope and preserve the deferred work in your final reply without marking it completed. Otherwise use blocked for concrete unresolved work.'
          );
        let summary = input['summary'];
        if (input['reuseCheckpointReply'] === true) {
          const driver = run.driverState as DriverState | null;
          const index = driver?.checkpointReplyIndex;
          // The only admissible suffix is [public answer, host checkpoint, finish call].
          // New inputs, tool receipts, other calls and reasoning-only replies cannot match.
          const reply = index === undefined ? undefined : driver?.transcript?.[index];
          if (
            summary !== undefined ||
            input['status'] !== 'completed' ||
            typeof index !== 'number' ||
            index !== (driver?.transcript?.length ?? 0) - 3 ||
            driver?.phase !== 'tools' ||
            !!driver.pendingSteers?.length ||
            driver.transcript.at(-1)?.toolCalls?.length !== 1 ||
            driver.transcript.at(-1)?.toolCalls?.[0]?.name !== 'agent.finish' ||
            reply?.role !== 'assistant' ||
            reply.toolCalls?.length ||
            reply.contentParts?.some((part) => part.type !== 'text')
          )
            throw new Error('finish_checkpoint_reply_unavailable');
          summary = reply.content;
        }
        if (typeof summary !== 'string' || !summary.trim())
          throw new Error('finish_summary_required');
        const report =
          input['goalCompletion'] === undefined
            ? undefined
            : sessionGoalCompletionReportSchema.parse(input['goalCompletion']);
        if (report && (input['status'] !== 'completed' || !store.readToolEvidence))
          throw new Error('goal_completion_evidence_required');
        if (report) {
          if (!options.goalCompletionPreflight)
            throw new Error('goal_completion_context_unavailable');
          await options.goalCompletionPreflight(run, report, signal);
        }
        const evidence = report
          ? await goalCompletionEvidence(report, (id) => store.readToolEvidence!(run.id, id))
          : undefined;
        const handoff =
          input['handoff'] === undefined
            ? undefined
            : sessionTaskHandoffSchema.parse(input['handoff']);
        return {
          status: input['status'],
          summary,
          ...(report ? { goalCompletion: { report, evidence } } : {}),
          ...(indexes?.length ? { steps } : {}),
          ...(handoff ? { handoff } : {})
        };
      }
    },
    {
      id: 'agent.result',
      description:
        'Read a successful tool result, its recorded arguments, or an original native failure in this run. If absent in this run, result/arguments may resolve an original call already present in the server-sealed same-Session history, with fresh membership and source authorization. Historical reads include sourceRunId and historical=true; they are not current-run completion evidence. A historical session.question result is its original publication receipt; the human answer comes from the current Session input. Index and failure remain current-run only. Use part=failure for a failed native call; it returns diagnostic text with outcome=failed and never makes that call successful goal evidence. Failed Office, memory, meeting and readback receipts require their resource owner and are not supported by this path. Use part=index with no callId to discover real source call IDs before citing goalCompletion evidence; never substitute an execution record ID or invent an ID. Index pages contain metadata only, with offset/nextOffset in entries and limit (default 20, maximum 50). goalEvidenceEligible means eligible for verification; goalObservationEligible means eligible only to establish a recorded observation, which may be a failure or historical result. These flags check receipt status, not whether it proves your requirement or whether current source has changed. Read original results and verify current state. For result/arguments/failure, callId may be the ledger ID or a unique provider call ID. Read the original source call directly, not a receipt from agent.result or session.evidence.read. Office sources require current resource access and a supported committed revision. Memory sources must still match current authorized content; read memory.read for current content instead of restoring an old receipt. part defaults to result. Pass the returned contentDigest as expectedDigest to verify subsequent reads. For result/arguments/failure, offset and maxCharacters select UTF-16 code-unit ranges (Office catalog results in this run default to 768 and return at most 1536 per page; other results default to 4096; continue using nextOffset); stored-json denotes serialized ledger JSON, not original provider bytes.',
      schema: z
        .strictObject({
          callId: z
            .string()
            .min(1)
            .describe('An original tool call ID. Omit for the index.')
            .optional(),
          part: z
            .enum(['result', 'arguments', 'failure', 'index'])
            .describe(
              'List calls with {"part":"index"}. To read one call, supply its callId and select result, arguments or failure.'
            )
            .default('result'),
          expectedDigest: z
            .string()
            .regex(/^sha256:[a-f0-9]{64}$/)
            .optional(),
          offset: z.number().int().nonnegative().default(0),
          maxCharacters: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(50).optional()
        })
        .refine(
          (input) =>
            input.part === 'index'
              ? input.callId === undefined &&
                input.expectedDigest === undefined &&
                input.maxCharacters === undefined
              : input.callId !== undefined && input.limit === undefined,
          {
            message:
              'Use part=index without callId, expectedDigest or maxCharacters; result/arguments/failure require callId and do not accept limit.'
          }
        ),
      async run(input, run, signal) {
        signal?.throwIfAborted();
        if (input['part'] === 'index') {
          if (!store.readToolEvidence) throw new Error('tool_result_index_unavailable');
          const native = (await store.listNativeToolResults?.(run.id)) ?? [];
          const legacy = await store.listCalls(run.id, ['succeeded']);
          const excluded = new Set([
            'agent.plan',
            'agent.finish',
            'tools.load',
            'catalog.search',
            'agent.result',
            'session.evidence.read'
          ]);
          const sources = [
            ...native.map((item) => ({
              callId: item.callId,
              tool: item.tool,
              recordedAt: item.recordedAt
            })),
            ...legacy
              .filter((item) => item.kind === 'tool')
              .map((item) => ({
                callId: item.id,
                tool: item.capabilityId,
                recordedAt: item.createdAt
              }))
          ]
            .filter((item) => !excluded.has(item.tool))
            .sort(
              (a, b) =>
                b.recordedAt.getTime() - a.recordedAt.getTime() || a.callId.localeCompare(b.callId)
            );
          const seen = new Set<string>();
          const calls = [];
          for (const source of sources) {
            signal?.throwIfAborted();
            if (seen.has(source.callId)) continue;
            seen.add(source.callId);
            const evidence = await store.readToolEvidence(run.id, source.callId);
            if (!evidence) continue;
            try {
              await authorizeEvidence(run, evidence, signal);
            } catch {
              signal?.throwIfAborted();
              continue;
            }
            let goalEvidenceEligible = true;
            try {
              await goalCompletionEvidence(
                {
                  objective: 'Receipt status check',
                  summary: 'Receipt status check',
                  criteria: [{ requirement: 'Receipt status check', callIds: [evidence.callId] }]
                },
                async () => evidence
              );
            } catch {
              goalEvidenceEligible = false;
            }
            let goalObservationEligible = true;
            try {
              await goalCompletionEvidence(
                {
                  objective: 'Receipt observation check',
                  summary: 'Receipt observation check',
                  criteria: [
                    {
                      requirement: 'Receipt observation check',
                      purpose: 'observation',
                      callIds: [evidence.callId]
                    }
                  ]
                },
                async () => evidence
              );
            } catch {
              goalObservationEligible = false;
            }
            calls.push({
              callId: evidence.callId,
              tool: evidence.tool,
              recordedAt: source.recordedAt.toISOString(),
              goalEvidenceEligible,
              goalObservationEligible
            });
          }
          const offset = (input['offset'] as number | undefined) ?? 0;
          const limit = (input['limit'] as number | undefined) ?? 20;
          const result = {
            part: 'index',
            rangeUnit: 'entries',
            offset,
            calls: calls.slice(offset, offset + limit),
            nextOffset: offset + limit < calls.length ? offset + limit : null
          };
          validateAgentResultIndex(input, result);
          return result;
        }
        const callId = input['callId'] as string;
        const failure = input['part'] === 'failure';
        const evidence = failure
          ? await store.readNativeToolFailure?.(run.id, callId)
          : store.readToolEvidence
            ? await store.readToolEvidence(run.id, callId)
            : await (async () => {
                // Compatibility for older storage adapters. They do not expose
                // whether native arguments were actually recorded; never invent {}.
                const native = (await store.listNativeToolResults?.(run.id)) ?? [];
                const found =
                  native.find((call) => call.callId === callId) ??
                  native.find((call) => call.callId === `tool:${callId}`);
                if (found)
                  return nativeToolEvidence({
                    callId: found.callId,
                    tool: found.tool,
                    value: found.value
                  });
                const call = (await store.listCalls(run.id, ['succeeded'])).find(
                  (row) => row.id === callId && row.kind === 'tool'
                );
                return call ? legacyToolEvidence(call) : null;
              })();
        if (!evidence && !failure && options.historicalResult) {
          const historical = await options.historicalResult(
            run,
            { ...input, maxCharacters: input['maxCharacters'] ?? defaultEvidenceCharacters },
            signal
          );
          signal?.throwIfAborted();
          if (historical) return historical;
        }
        signal?.throwIfAborted();
        if (!evidence) throw new Error('tool_result_not_found');
        if (failure && !toolFailureReadbackSupported(evidence.tool))
          throw new Error('tool_failure_readback_unsupported');
        // Readback receipts are copies, not independent source grants. In
        // particular they must not replay Office content after revocation.
        if (['agent.result', 'session.evidence.read'].includes(evidence.tool))
          throw new Error('tool_evidence_read_original_source');
        await authorizeEvidence(run, evidence, signal);
        if (
          failure &&
          !isDeepStrictEqual(await store.readNativeToolFailure?.(run.id, evidence.callId), evidence)
        )
          throw new Error('tool_evidence_changed_or_unavailable');
        signal?.throwIfAborted();
        const part = input['part'] as 'result' | 'arguments' | 'failure';
        const material = part === 'failure' ? evidence.result : evidence[part];
        if (!material) throw new Error('tool_arguments_unavailable');
        const text = material.content;
        const contentDigest = historyContentDigest(text);
        if (input['expectedDigest'] !== undefined && input['expectedDigest'] !== contentDigest)
          throw new Error('tool_evidence_digest_mismatch');
        // maxCharacters is an upper bound; nextOffset always addresses the original receipt.
        const page =
          part === 'result' && isOfficeCatalog(evidence.tool, evidence.arguments?.content)
            ? { ...input, maxCharacters: Math.min(Number(input.maxCharacters ?? 768), 1536) }
            : input;
        return {
          callId: evidence.callId,
          tool: evidence.tool,
          part,
          ...(failure ? { outcome: 'failed' as const } : {}),
          contentDigest,
          encoding: material.encoding,
          rangeUnit: 'utf16-code-units',
          ...evidencePage(text, page)
        };
      }
    }
  ];
}
