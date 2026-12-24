import {
  connectionInteractionDecisionSchema,
  type ConnectionInteractionDecision,
  type ConnectionInteractionView,
  type ConnectionInteractionAnswerResult
} from '@keeco/contracts';
import { z } from 'zod';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import type { SessionDelegation } from '@keeco/session';

export interface GenuiPermissionDecision {
  runId: string;
  callId: string;
  requestDigest: string;
  decision: 'approved' | 'rejected';
  principal: ExecutionPrincipal;
}
export interface GenuiPermissionResult {
  ok: boolean;
  missing?: boolean;
  reason?: string;
  result?: unknown;
}
export interface GenuiConnectionActor {
  runId: string;
  principal: ExecutionPrincipal;
}
export interface GenuiConnectionAnswer extends GenuiConnectionActor, ConnectionInteractionDecision {
  requestId: string;
}
export interface GenuiConnectionInteractionsPort {
  list(input: GenuiConnectionActor): Promise<ConnectionInteractionView[] | null>;
  listSession(input: {
    sessionId: string;
    principal: ExecutionPrincipal;
  }): Promise<ConnectionInteractionView[] | null>;
  respond(input: GenuiConnectionAnswer): Promise<ConnectionInteractionAnswerResult>;
}
const connectionAnswerSchema = z.strictObject({
  ...connectionInteractionDecisionSchema.shape,
  runId: z.string().min(1),
  requestId: z.string().min(1),
  principal: z.unknown()
});
export interface GenuiInteractionPorts {
  connection?: GenuiConnectionInteractionsPort;
  questions?: Pick<SessionDelegation, 'ask' | 'answer' | 'answerBatch'>;
  /** The execution owner rechecks visibility, digest, expiry and pending CAS. */
  permission?: (input: GenuiPermissionDecision) => Promise<GenuiPermissionResult>;
}
const decisionSchema = z.strictObject({
  runId: z.string().min(1),
  callId: z.string().min(1),
  requestDigest: z.string().min(1),
  decision: z.enum(['approved', 'rejected']),
  principal: z.unknown()
});

/** Question and permission interaction dispatch. Never interprets model text as
 * consent and never duplicates the execution owner's permission ledger. */
export class GenuiInteractions {
  private ports: GenuiInteractionPorts = {};
  bind(ports: GenuiInteractionPorts): void {
    for (const key of ['questions', 'permission', 'connection'] as const)
      if (ports[key] && this.ports[key]) throw new Error(`genui_interaction_already_bound: ${key}`);
    this.ports = { ...this.ports, ...ports };
  }
  ask(...args: Parameters<SessionDelegation['ask']>) {
    if (!this.ports.questions) throw new Error('genui_questions_unavailable');
    return this.ports.questions.ask(...args);
  }
  answer(...args: Parameters<SessionDelegation['answer']>) {
    if (!this.ports.questions) throw new Error('genui_questions_unavailable');
    return this.ports.questions.answer(...args);
  }
  answerBatch(...args: Parameters<SessionDelegation['answerBatch']>) {
    if (!this.ports.questions) throw new Error('genui_questions_unavailable');
    return this.ports.questions.answerBatch(...args);
  }
  listConnections(input: GenuiConnectionActor): Promise<ConnectionInteractionView[] | null> {
    if (input.principal.subject.kind !== 'user') throw new Error('genui_human_decision_required');
    if (!this.ports.connection) throw new Error('genui_connection_unavailable');
    return this.ports.connection.list(input);
  }
  listSessionConnections(input: {
    sessionId: string;
    principal: ExecutionPrincipal;
  }): Promise<ConnectionInteractionView[] | null> {
    if (input.principal.subject.kind !== 'user') throw new Error('genui_human_decision_required');
    if (!this.ports.connection) throw new Error('genui_connection_unavailable');
    return this.ports.connection.listSession(input);
  }
  decideConnection(input: GenuiConnectionAnswer): Promise<ConnectionInteractionAnswerResult> {
    connectionAnswerSchema.parse(input);
    if (input.principal.subject.kind !== 'user') throw new Error('genui_human_decision_required');
    if (!this.ports.connection) throw new Error('genui_connection_unavailable');
    return this.ports.connection.respond(input);
  }
  decidePermission(input: GenuiPermissionDecision): Promise<GenuiPermissionResult> {
    decisionSchema.parse(input);
    if (input.principal.subject.kind !== 'user') throw new Error('genui_human_decision_required');
    if (!this.ports.permission) throw new Error('genui_permission_unavailable');
    return this.ports.permission(input);
  }
}
