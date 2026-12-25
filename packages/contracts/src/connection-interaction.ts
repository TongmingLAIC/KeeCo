import { z } from 'zod';

/** Non-secret connection choices. A selection is a resource reference, never a grant. */
export const connectionRequirementCandidateSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('local'),
    connectionId: z.string().min(1),
    serviceAuthorization: z.literal(true).optional(),
    authorization: z
      .strictObject({
        reason: z.enum(['scope', 'reauth']),
        requestedScopes: z.array(z.string().min(1))
      })
      .optional(),
    label: z.string().min(1)
  }),
  z.strictObject({
    kind: z.literal('remote'),
    connectionId: z.string().min(1),
    linkId: z.string().min(1),
    label: z.string().min(1)
  })
]);
export type ConnectionRequirementCandidate = z.infer<typeof connectionRequirementCandidateSchema>;

/** The operation that is waiting; only actionable connection states belong here. */
export const connectionRequirementSchema = z.strictObject({
  providerId: z.string().min(1),
  providerTitle: z.string().min(1),
  connectorId: z.string().min(1),
  operationId: z.string().min(1),
  operationTitle: z.string().min(1),
  operationVersion: z.string().min(1),
  requestedScopes: z.array(z.string().min(1)),
  // Provider authentication only (e.g. refresh access), never operation admission or request identity.
  authorizationScopes: z.array(z.string().min(1)).optional(),
  // Display metadata only; tool authorization always uses requestedScopes.
  scopeTitles: z.record(z.string().min(1), z.string().min(1)).optional(),
  reason: z.enum(['none', 'choose', 'scope', 'reauth']),
  candidates: z.array(connectionRequirementCandidateSchema)
});
export type ConnectionRequirement = z.infer<typeof connectionRequirementSchema>;

/** Browser submissions contain a choice only; actor and writer are server facts. */
export const connectionInteractionResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dismissed') }),
  z.strictObject({
    kind: z.literal('selected'),
    selection: z.strictObject({
      kind: z.literal('local'),
      connectionId: z.string().min(1)
    })
  })
]);
export type ConnectionInteractionResponse = z.infer<typeof connectionInteractionResponseSchema>;
export const connectionInteractionDecisionSchema = z.strictObject({
  requestDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  expectedRevision: z.number().int().positive(),
  response: connectionInteractionResponseSchema
});
export type ConnectionInteractionDecision = z.infer<typeof connectionInteractionDecisionSchema>;
/** Deliberate projection: never expose writer fences, execution proofs or argument evidence. */
export interface ConnectionInteractionView {
  id: string;
  runId: string;
  callId: string;
  requestDigest: string;
  revision: number;
  status: 'pending' | 'selected' | 'dismissed' | 'expired' | 'cancelled';
  requirement: ConnectionRequirement;
  /** An earlier call in this run can constrain a still-unanswered request. */
  pinnedConnectionId?: string;
  selection: Extract<ConnectionInteractionResponse, { kind: 'selected' }>['selection'] | null;
  expiresAt: string;
  ready: boolean;
}
export type ConnectionInteractionAnswerResult =
  | { ok: true; interaction: ConnectionInteractionView }
  | { ok: false; missing: boolean; reason: string };
