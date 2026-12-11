import { answerContinuationOf, type SessionInputRecord } from './admission.js';
import type { AppendEventInput } from './ports.js';
import type { SessionQuestionRecord } from './delegation.js';

export type QuestionSource = Pick<
  SessionQuestionRecord,
  'questionId' | 'askedByRun' | 'sourceInputSeq'
>;

export function questionFollowUpRefusal(
  { questionId, askedByRun, sourceInputSeq }: QuestionSource,
  reason: string,
  message: string,
  occurredAt: Date
): AppendEventInput {
  const eventId = `question:${questionId}:follow-up-refused`;
  return {
    eventId,
    type: 'question.follow_up_refused',
    source: { kind: 'question', id: questionId, eventId },
    actor: { type: 'service', id: 'delegation' },
    itemId: `question:${questionId}`,
    payload: { questionId, askedByRun, sourceInputSeq, reason, message },
    occurredAt
  };
}

/** Updates retain the same semantic seat as input.accepted. In particular,
 * an internal question continuation must never become a second human turn. */
function retiredCompanionGreeting(actor: { type: string; authorityCeiling?: unknown }): boolean {
  // Tolerates history written by the retired companion layer.
  return (
    actor.type === 'service' &&
    (actor.authorityCeiling as { trigger?: string } | null)?.trigger === 'companion-greeting'
  );
}

export function inputEventIdentity(input: SessionInputRecord) {
  const actor = {
    type: input.actorType,
    id: input.actorId,
    authorityCeiling: input.authorityCeiling
  };
  const answer = answerContinuationOf(actor, input.content);
  return {
    inputId: input.id,
    inputSeq: input.inputSeq,
    kind: input.kind,
    ...(answer
      ? {
          origin: 'question-answer',
          questionId: answer.questionId,
          continuationRunId: answer.runId,
          responseMode: answer.responseMode
        }
      : retiredCompanionGreeting(actor)
        ? { origin: 'companion-greeting' }
        : {})
  };
}
