import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  closeReasonSchema,
  entityIdSchema,
  interactionErrorSchema,
  resourceBindingSchema,
  revisionSchema,
  semanticActionSchema,
  waitRequestSchema
} from '@keeco/interaction-contracts';
import {
  observeRequestSchema,
  trustedExecutionEnvelopeSchema,
  trustedResourceSpecSchema
} from '@keeco/interaction-runtime';

/**
 * Remote browser call codec — WP10 remote-provider slice. The node wire
 * contract carries an args DIGEST, not args; this module defines what
 * actually travels over the broker as the staged payload for one browser
 * invocation, shared verbatim by both ends:
 *
 *   control plane:  build RemoteCall → stage(JSON) → dispatch envelope
 *   node:           getArgs → verify digest → parse RemoteCall → provider
 *
 * Every payload is built by the control plane inside its authority (the
 * trusted execution envelope travels as data, authenticated by the
 * envelope's args-digest proof — the node never accepts a client-authored
 * TEE over this path). Files and uploads use a separate bounded byte bridge
 * authenticated by the node credential and scoped to this exact invocation.
 * Resource authorization is checked again before releasing transferred data.
 */

const activationRefSchema = z.strictObject({
  activationId: entityIdSchema,
  generation: revisionSchema
});

export const remoteCallSchema = z.discriminatedUnion('op', [
  /** Provision: launch the remote browser for an already-started activation. */
  z.strictObject({
    op: z.literal('open'),
    spec: trustedResourceSpecSchema,
    activation: activationRefSchema
  }),
  z.strictObject({
    op: z.literal('close'),
    binding: resourceBindingSchema,
    reason: closeReasonSchema
  }),
  z.strictObject({
    op: z.literal('observe'),
    binding: resourceBindingSchema,
    request: observeRequestSchema,
    tee: trustedExecutionEnvelopeSchema
  }),
  z.strictObject({
    op: z.literal('act'),
    binding: resourceBindingSchema,
    action: semanticActionSchema,
    tee: trustedExecutionEnvelopeSchema
  }),
  z.strictObject({
    op: z.literal('wait'),
    binding: resourceBindingSchema,
    request: waitRequestSchema,
    tee: trustedExecutionEnvelopeSchema
  }),
  z.strictObject({
    op: z.literal('navigate'),
    binding: resourceBindingSchema,
    url: z.string().min(1).max(2_048),
    timeoutMs: z.number().int().min(100).max(60_000).optional()
  }),
  z.strictObject({
    op: z.literal('navigationInfo'),
    binding: resourceBindingSchema
  }),
  z.strictObject({
    op: z.literal('navigateHistory'),
    binding: resourceBindingSchema,
    command: z.enum(['back', 'forward', 'reload'])
  }),
  z.strictObject({
    op: z.literal('tabs'),
    binding: resourceBindingSchema
  }),
  z.strictObject({
    op: z.literal('read'),
    binding: resourceBindingSchema,
    budgetChars: z.number().int().min(64).max(65_536).optional(),
    tee: trustedExecutionEnvelopeSchema
  }),
  z.strictObject({
    op: z.literal('files'),
    binding: resourceBindingSchema,
    tee: trustedExecutionEnvelopeSchema
  }),
  z.strictObject({
    op: z.literal('upload'),
    binding: resourceBindingSchema,
    tee: trustedExecutionEnvelopeSchema,
    input: z.strictObject({
      attachmentId: entityIdSchema,
      targetRef: z.string().min(1).max(512),
      observationRevision: revisionSchema
    })
  }),
  z.strictObject({
    op: z.literal('diagnostics'),
    binding: resourceBindingSchema
  })
]);
export type RemoteCall = z.infer<typeof remoteCallSchema>;

/** The node's answer payload: the provider return value, or an honest error. */
export const remoteOpResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: interactionErrorSchema })
]);
export type RemoteOpResult = z.infer<typeof remoteOpResultSchema>;

/** Exactly what the dispatch envelope's argsDigest commits to. */
export function remoteCallDigest(call: RemoteCall): string {
  return createHash('sha256').update(JSON.stringify(call)).digest('hex');
}

/** The envelope-level binding of a call (resource + activation + generation). */
export function remoteCallEnvelopeBinding(call: RemoteCall): {
  resourceId: string;
  activationId: string;
  generation: number;
} {
  if (call.op === 'open')
    return {
      resourceId: call.spec.resourceId,
      activationId: call.activation.activationId,
      generation: call.activation.generation
    };
  return {
    resourceId: call.binding.resourceId,
    activationId: call.binding.activationId,
    generation: call.binding.generation
  };
}

/** The provider alias a scope check must cover for this call. */
export function remoteCallProviderId(call: RemoteCall): string {
  return call.op === 'open' ? call.spec.providerId : call.binding.providerId;
}

/** Which calls may change the world (journal effect semantics, §7.2). */
export function remoteCallEffect(call: RemoteCall): 'none' | 'possible' {
  return call.op === 'act' ||
    call.op === 'navigate' ||
    call.op === 'navigateHistory' ||
    call.op === 'upload'
    ? 'possible'
    : 'none';
}
