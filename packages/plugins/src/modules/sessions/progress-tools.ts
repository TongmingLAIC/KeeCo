import {
  finishConditionSchema,
  mayFinishOnCondition,
  goalDescription,
  handoffDescription,
  conditionDescription
} from '@keeco/plugin-platform/composition/portable';
export {
  finishConditionSchema,
  mayFinishOnCondition,
  finishWithoutCondition,
  sessionFinishView
} from '@keeco/plugin-platform/composition/portable';
import { z } from 'zod';
import {
  projectFilePathSchema,
  sessionGoalCompletionReportSchema,
  sessionTaskHandoffSchema
} from '@keeco/contracts';
import type { DriverState } from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '../types.js';
import { GoalCompletionError, goalCompletionEvidence } from './goal-completion-evidence.js';
import { authorizePlanEvidence } from './execute-plan.js';
import type { agentRuntimeTools } from './tools.js';

const planSteps = z
  .array(
    z.strictObject({
      text: z.string().min(1).max(1000),
      status: z.enum(['pending', 'in_progress', 'completed']),
      editPaths: z
        .array(projectFilePathSchema)
        .min(1)
        .max(16)
        .optional()
        .describe(
          'For coordinated local code changes only. List exact relative files to save with workspace.files.edit or write in this run. Keep them on the step after completion. Exclude files only inspected, moved or deleted. Revise the plan when the approach changes.'
        )
    })
  )
  .min(1)
  .max(50)
  .refine((steps) => steps.filter((step) => step.status === 'in_progress').length <= 1, {
    message: 'Work through one in_progress plan step at a time.'
  })
  .refine((steps) => new Set(steps.flatMap((step) => step.editPaths ?? [])).size <= 64, {
    message: 'Keep at most 64 distinct local edit targets in the plan.'
  });

const finishDescription =
  'Write the final answer once in summary, preserving the requested format: the result first, as short as the request allows, without retelling the steps. Send no duplicate reply. Ordinary replies without a plan may end directly. By default finish after observing verified results, alone or after one final agent.plan update with all steps verified completed. Alternatively, completedStepIndexes closes already verified steps (including delivery of the final reply) in this call. Unfinished work blocks completed status. Use blocked for concrete unresolved work, session.question for missing user input. Do not present earlier actions or memory saves as work done this turn.';
export function sessionProgressTools(
  options: Pick<
    Parameters<typeof agentRuntimeTools>[0],
    'store' | 'beforeFinish' | 'goalCompletionPreflight' | 'planAccess'
  >
): BuiltinToolContribution[] {
  const { store } = options;
  const nativePlan = async (runId: string) => {
    const latest = (
      (await store.listNativeToolResults?.(runId, ['agent.plan', 'agent.finish'])) ?? []
    )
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
    return z.object({ steps: planSteps }).parse(latest.value).steps;
  };
  return [
    {
      id: 'agent.plan',
      description:
        'Track an explicitly requested plan or independently verifiable milestones; a lookup and receipt verification need no plan. Continue related work from verified history; new requests need their own plan. Keep only the current requested scope: deferred work belongs in the final reply as future work, not completed steps or blockers. Keep at most one in_progress step. Use editPaths for coordinated local saves. Update when a step changes, completes or new evidence changes the plan, not before every call or only at the end. Batch updates with independent work, but mark work completed only AFTER observing success, never in the batch executing it. Failed/refused work is not complete. Omit steps to read this run’s latest durable plan only if absent from context.',
      schema: z
        .strictObject({
          steps: planSteps.optional(),
          changeReason: z
            .string()
            .trim()
            .min(1)
            .max(500)
            .optional()
            .describe(
              'When removing a previously planned edit path, explain what changed and how the requirement is covered.'
            )
        })
        .refine((input) => !input.changeReason || !!input.steps, {
          message: 'Supply the revised steps with changeReason.'
        }),
      async run(input, run) {
        if (input['steps']) {
          const steps = input['steps'] as z.infer<typeof planSteps>;
          const previous =
            (run.driverState as Pick<DriverState, 'plan'> | undefined)?.plan ??
            (await nativePlan(run.id));
          if (!input['changeReason'] && previous?.some((step) => step.editPaths?.length)) {
            const next = new Set(steps.flatMap((step) => step.editPaths ?? []));
            const dropped = previous
              .flatMap((step) => step.editPaths ?? [])
              .filter((path) => !next.has(path));
            if (dropped.length)
              throw new Error(
                `Missing planned edits ${JSON.stringify(dropped.slice(0, 3))}. Keep paths on completed steps or supply changeReason with the revised plan.`
              );
          }
          return { steps };
        }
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
      description: finishDescription + conditionDescription + goalDescription + handoffDescription,
      schema: z
        .strictObject({
          status: z.enum(['completed', 'blocked']),
          summary: z
            .string()
            .min(1)
            .describe(
              'The final answer, as short as the request allows and without the process. Required unless reuseCheckpointReply is true; never send an empty summary.'
            )
            .optional(),
          reuseCheckpointReply: z.literal(true).optional(),
          completedStepIndexes: z.array(z.number().int().min(0).max(49)).max(50).optional(),
          ifVerified: finishConditionSchema
            .describe(
              'Only for a write offering this option. KeeCo shows the summary if every item is verified, otherwise you continue with the result. State only the requested changes. Wait for results instead if an explanation, comparison or other output is needed.'
            )
            .optional(),
          handoff: sessionTaskHandoffSchema
            .describe(
              'Propose a mode for unfinished work: plan when an approach needs approval before changes (coupled, unclear or risky work); goal for sustained work across turns or waiting over time (user confirmation required); execute for an already agreed approach. Never use to skip verification or for finished/simple work. Omit in plan mode and automatic goal rounds; a goal needing another approach ends blocked. task must stand alone with objective, scope and constraints; reason is one user-facing sentence. Grants no permission or resource; status describes this turn.'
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
          if (
            value.ifVerified &&
            (value.status !== 'completed' ||
              value.reuseCheckpointReply ||
              value.completedStepIndexes?.length ||
              value.handoff ||
              value.goalCompletion)
          )
            ctx.addIssue({
              code: 'custom',
              path: ['ifVerified'],
              message: 'ifVerified goes only with status completed and a summary.'
            });
        }),
      async run(input, run, signal) {
        if (input['ifVerified'] && !mayFinishOnCondition(run.input.sessionContext))
          throw new Error('Observe the result of this work first, then finish without ifVerified.');
        const state = run.driverState as {
          plan?: DriverState['plan'];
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
          currentPlan = planSteps.parse(parsed.steps);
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
          throw new GoalCompletionError('goal_completion_evidence_required');
        let scope;
        if (report) {
          if (!options.goalCompletionPreflight)
            throw new GoalCompletionError('goal_completion_context_unavailable');
          scope = await options.goalCompletionPreflight(run, report, signal);
        }
        const evidence = report
          ? await goalCompletionEvidence(
              report,
              async (id) => {
                const receipt = await store.readToolEvidence!(run.id, id);
                if (receipt?.tool === 'agent.executePlan')
                  await authorizePlanEvidence(options.planAccess?.(), run, receipt, signal);
                return receipt;
              },
              undefined,
              (id) => run.binding?.tools.find((tool) => tool.capability === id)?.sessionRole,
              scope
            )
          : undefined;
        const handoff =
          input['handoff'] === undefined
            ? undefined
            : sessionTaskHandoffSchema.parse(input['handoff']);
        if (input.status === 'completed') {
          await options.beforeFinish?.(run, {
            editPaths: [...new Set(steps?.flatMap((step) => step.editPaths ?? []))],
            ...(evidence
              ? {
                  goalVerificationCallIds: evidence
                    .filter((entry) => entry.purpose !== 'observation')
                    .map((entry) => entry.callId)
                }
              : {})
          });
        }
        return {
          status: input['status'],
          summary,
          ...(report
            ? {
                goalCompletion: {
                  report,
                  evidence,
                  ...(scope?.semanticReview ? { reviewRequired: true } : {})
                }
              }
            : {}),
          ...(indexes?.length ? { steps } : {}),
          ...(handoff ? { handoff } : {})
        };
      }
    }
  ];
}
