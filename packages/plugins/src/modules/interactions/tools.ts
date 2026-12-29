import { sessionHumanInputTool } from './human-input-tool.js';
export { sessionHumanInputTool } from './human-input-tool.js';
import { isEntityId } from '@keeco/ids';
import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import { genuiRequestSchema, type GenuiService } from '@keeco/genui';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';

/**
 * Interaction surfaces a Session exposes to the model: asking a durable
 * question, discovering GenUI protocols and publishing a real interface.
 *
 * The GenUI service itself stays its own package; this module owns the tool
 * definitions, descriptions and the trusted context derived from the run.
 */

/** The only host service these tools need; resolved per invocation. */
export interface InteractionToolHost {
  genui: GenuiService;
}

const empty = z.strictObject({});

function context(
  resolve: () => InteractionToolHost | null,
  run: RunRecord,
  dispatch?: { readonly callId: string }
) {
  const owners = resolve();
  const ctx = sessionToolContext(run, dispatch);
  if (!owners) throw new Error('session_tool_context_required');
  return { owners, ...ctx };
}

/**
 * Ordered contributions. `session.question` keeps its historical position
 * when the host splices these tools into the native list.
 */
export function interactionNativeTools(
  resolve: () => InteractionToolHost | null
): BuiltinToolContribution[] {
  const publishPrompt: BuiltinToolContribution['run'] = async (input, run, _signal, dispatch) => {
    const ctx = context(resolve, run, dispatch);
    const result = await ctx.owners.genui.interactions.ask(ctx.scope, ctx.actor, ctx.sessionId, {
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
  return [
    {
      ...sessionHumanInputTool,
      sideEffect: 'idempotent',
      activity: 'ask',
      description:
        'Ask when missing information would materially change the next action. Every question is optional: the UI offers Skip. If skipped, continue with known facts without repeating the question; report any work that genuinely cannot proceed. A skip is not a selected option, a persistent preference or an approval. Ask ONE decision in one short sentence, preferably within 60 characters (maximum 160). Do not combine multiple questions, repeat the user request, add an introductory paragraph, list examples, or describe your planned work. Put essential context in a brief preceding message only when the decision cannot be understood without it. Offer 2–5 short, distinct answers for the same decision when useful; free text is always available, so do not add an Other option. For example: question="这份 AgentOS PPT 侧重哪个方向？", options=["概念与技术全景", "技术架构", "产品与应用场景"]. A preview image uses {"label":"商务汇报","imageAttachmentId":"<attachment id>"}; the answer is still the label. Use existing context and reasonable assumptions for non-blocking details instead of asking. Execution yields until the human answers; the answer resumes this Session through its existing input ledger. Never assume approval.',
      schema: z.strictObject({
        question: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .describe('One concise question about one decision. No preamble or multi-question list.'),
        options: z
          .array(
            z.union([
              z.string().trim().min(1).max(80),
              z.strictObject({
                label: z.string().trim().min(1).max(80),
                imageAttachmentId: z.string().refine(isEntityId)
              })
            ])
          )
          .max(5)
          .optional()
          .describe(
            'Short alternatives for the same decision. A string is the answer text. An object may add imageAttachmentId, an attachment id returned by a preview, shown beside that text. The selected answer is the text. Omit when a free-text answer is needed.'
          )
      }),
      async run(input, run, _signal, dispatch) {
        const ctx = context(resolve, run, dispatch);
        if (run.input.sessionContext?.parentRunId)
          throw new Error('child_question_requires_parent：请将问题交回父任务。');
        const result = await ctx.owners.genui.interactions.ask(
          ctx.scope,
          ctx.actor,
          ctx.sessionId,
          {
            sourceKey: ctx.key,
            question: input['question'] as string,
            askedByRun: run.id,
            blocking: 'run',
            ...(input['options']
              ? {
                  options: (
                    input['options'] as Array<
                      string | { label: string; imageAttachmentId?: string }
                    >
                  ).map((option) =>
                    typeof option === 'string'
                      ? option
                      : {
                          label: option.label,
                          ...(option.imageAttachmentId
                            ? { imageAttachmentId: option.imageAttachmentId }
                            : {})
                        }
                  )
                }
              : {})
          }
        );
        return {
          questionId: result.question.questionId,
          status: result.question.status,
          awaitingHuman: result.question.status === 'asked',
          ...(result.question.status === 'answered' ? { answer: result.question.answer } : {})
        };
      }
    },
    {
      id: 'genui.catalog',
      description:
        'List installed GenUI protocols with exact versions, JSON schemas, examples and interaction guidance. Use these contracts before generating an interactive message card.',
      schema: empty,
      async run(_input, run, _signal, dispatch) {
        return { protocols: context(resolve, run, dispatch).owners.genui.list() };
      }
    },
    {
      id: 'genui.publish',
      sideEffect: 'idempotent',
      description:
        'Publish a registered GenUI card inside this conversation. Discover exact protocol versions and parameter schemas with genui.catalog. For Baidu use {protocol:"baidu.search",version:"1.0.0",data:{query:"search terms"}}. The user can edit and search; publishing does not fetch results. For a useful personal question use user.prompt@1.0.0 with question and choices. Never invent an approval or claim permission was granted; permission cards come only from real pending execution requests.',
      schema: genuiRequestSchema,
      async run(input, run, _signal, dispatch) {
        const ctx = context(resolve, run, dispatch);
        const request = genuiRequestSchema.parse(input);
        const prepared = ctx.owners.genui.prepare(request);
        if (request.protocol === 'user.prompt')
          return publishPrompt(request.data, run, _signal, dispatch);
        const result = await ctx.owners.genui.publish(ctx.scope, ctx.actor, ctx.sessionId, {
          ...prepared,
          sourceCallId: ctx.callId
        });
        if (result.outcome === 'refused') throw new Error(result.message);
        return {
          surfaceId: result.surface.surfaceId,
          dataRevision: result.surface.dataRevision,
          published: true
        };
      }
    }
  ];
}
