import { z } from 'zod';
import {
  entityIdSchema,
  observedTargetSchema,
  providerVersionSchema,
  resourceBindingSchema,
  sha256HexSchema
} from './interaction/index.js';

/**
 * Trusted resource specification — server-built, node-verified. The provider
 * resolves the registered alias and pinned version; models and clients can
 * never supply executable paths, arbitrary CDP endpoints or `latest`.
 */
export const trustedResourceSpecSchema = z.strictObject({
  resourceId: entityIdSchema,
  kind: z.enum(['browser', 'computer']),
  providerId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  /** Resolved by the installation binding before dispatch. */
  providerVersion: providerVersionSchema,
  nodeId: entityIdSchema,
  /** Immutable execution-node provenance for remote providers; aliases are not authority. */
  executionNodeId: entityIdSchema.optional(),
  /** Launch a fresh isolated instance or attach to a host-registered one. */
  launchMode: z.enum(['isolated', 'attach']),
  /** One isolated browser observation. Never publish it as an interactive resource. */
  temporary: z.literal(true).optional(),
  /** Host-registered attach endpoint reference; never a raw client URL. */
  attachEndpointRef: z.string().max(256).optional(),
  /**
   * WP12 step 1: server-resolved enterprise endpoint URL (live-membership
   * overlay). Filled exclusively by the service from the enterprise registry
   * at open time — models and clients still quote only the ref; an absent
   * field means the config registry resolves the ref as before.
   */
  attachEndpointUrl: z.string().max(2_048).optional(),
  /**
   * Enterprise provenance (AGENTS.md 企业策略跟随具体资源及操作): the registry
   * row's entity id and owning tenant, sealed at open next to the URL. The
   * pair is the authoritative association every later use-boundary recheck
   * quotes — a revoked row (or a re-registered same-ref NEW row, which gets a
   * new id) fails the exact-entity recheck, so an old binding never falls back
   * to a personal/config ref of the same name and never auto-revives. Absent
   * = the ref resolved through the host config registry (personal), which no
   * enterprise check may touch.
   */
  attachEndpointId: z.string().max(128).optional(),
  attachTenantId: z.string().max(128).optional(),
  profileRef: z.string().max(256).optional(),
  downloadStagingRef: z.string().max(256).optional(),
  /**
   * WP08 computer scope: server-resolved application reference (bundle id
   * like `com.apple.calculator`, or an app name) for an isolated native app
   * launch. Absent = desktop scope (whole display). Never a raw executable
   * path, script or shell line — the provider resolves the name through the
   * driver's own launch surface, so models/clients cannot reach arbitrary
   * binaries. Browser resources never set this field.
   */
  appRef: z.string().max(256).optional()
});
export type TrustedResourceSpec = z.infer<typeof trustedResourceSpecSchema>;

/**
 * Trusted execution envelope — design §8. Injected exclusively by the
 * authority after validating account, run, installation binding, target,
 * budget and action. A model or client submitting any of these fields is a
 * protocol violation, not a faster path.
 */
export const trustedExecutionEnvelopeSchema = z.strictObject({
  initiator: z.literal('human').optional(),
  invocationId: entityIdSchema,
  operationId: entityIdSchema,
  subjectId: entityIdSchema,
  runId: entityIdSchema,
  binding: resourceBindingSchema,
  leaseId: entityIdSchema,
  /**
   * Monotonic control fence; stale fences are refused by node and plane.
   * Unlike generation/revision this domain is 0-BASED: a resource is created
   * at fence 0 (migration 0261) and the fence only advances on lifecycle
   * transitions (lease revoke/expire), so a first lease's envelopes and
   * operations legitimately carry 0. Run-9 lesson: reusing the positive
   * revisionSchema here rejected every first-generation remote act with a
   * generic payload error.
   */
  fence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  expected: observedTargetSchema.optional(),
  argsDigest: sha256HexSchema,
  policyRevision: z.string().min(1).max(200),
  deadline: z.iso.datetime(),
  /** Node-verifiable limited-delegation reference; not a bare client claim. */
  grantRef: z.string().min(1).max(256)
});
export type TrustedExecutionEnvelope = z.infer<typeof trustedExecutionEnvelopeSchema>;

/** Observe request: explicit scope and budgets (§8.1 browser.observe). */
export const observeRequestSchema = z.strictObject({
  targetRef: z.string().min(1).max(256).optional(),
  modes: z
    .array(z.enum(['dom', 'ax', 'image']))
    .min(1)
    .max(3),
  textBudgetBytes: z.number().int().min(256).max(32_768).optional(),
  imageLongEdgePx: z.number().int().min(64).max(1_600).optional()
});
export type ObserveRequest = z.infer<typeof observeRequestSchema>;
