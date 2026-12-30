/**
 * Cross-entry connection / claim / takeover read-only view DTOs
 * (edge-cloud stage B, interfaces.md §9.7 — A05's renderer freeze request).
 *
 * Browser-safe presentation facts only: no credentials, secrets, file paths
 * or host internals ever appear in these shapes. The serving side derives
 * every field from its own authority rows; the renderer never decides
 * authorization, it only renders and issues the principal-scoped
 * grant/revoke/takeover commands the routes already guard.
 */
import { z } from 'zod';
import { connectionIndexViewSchema } from './connector-registry.js';

/** Where a peer endpoint lives (presentation label, never an address). */
export const connectionPeerKindSchema = z.enum([
  'desktop',
  'web',
  'cloud',
  'mobile',
  'device',
  'service'
]);
export type ConnectionPeerKind = z.infer<typeof connectionPeerKindSchema>;

/** Which execution entry a fact refers to (A05's takeover/location views). */
export const executionEntrySchema = z.enum(['desktop', 'web', 'cloud', 'mobile']);
export type ExecutionEntry = z.infer<typeof executionEntrySchema>;

const isoTimestampSchema = z.string().min(1);

/** One connection as the status view shows it (server assigns `id`). */
export const connectionSummarySchema = z
  .object({
    id: z.string().min(1),
    direction: z.enum(['inbound', 'outbound']),
    peer: z.object({
      kind: connectionPeerKindSchema,
      label: z.string()
    }),
    status: z.enum(['pending', 'active', 'degraded', 'revoked', 'expired']),
    scopes: z.array(z.string().min(1)),
    credentialGeneration: z.number().int().nonnegative(),
    establishedAt: isoTimestampSchema,
    lastSeenAt: isoTimestampSchema,
    expiresAt: z.nullable(isoTimestampSchema)
  })
  .strict();
export type ConnectionSummary = z.infer<typeof connectionSummarySchema>;

/** Payload the render bridge hands to `window.keecoHost.onConnectionStatus`. */
export const connectionStatusEventSchema = connectionSummarySchema;
export type ConnectionStatusEvent = z.infer<typeof connectionStatusEventSchema>;

/**
 * Identity-claim progress for THIS host's local default account. External
 * auth, data claim and upload each carry their own authorization — the view
 * never infers a login state, requests registration, or switches spaces.
 */
export const identityClaimStateSchema = z
  .object({
    state: z.enum(['unclaimed', 'claiming', 'claimed', 'declined']),
    localDefaultId: z.string().min(1),
    claimable: z.boolean(),
    blockers: z.array(z.string().min(1))
  })
  .strict();
export type IdentityClaimState = z.infer<typeof identityClaimStateSchema>;

/** One candidate entry a takeover may move ownership to. */
export const entryRefSchema = z
  .object({
    entry: executionEntrySchema,
    label: z.string()
  })
  .strict();
export type EntryRef = z.infer<typeof entryRefSchema>;

/** Ownership-takeover facts (rides the existing event log; no new authority). */
export const takeoverStateSchema = z
  .object({
    sessionId: z.string().min(1),
    ownerEntryId: z.string().min(1),
    candidates: z.array(entryRefSchema),
    since: isoTimestampSchema,
    reason: z.enum(['manual', 'failover'])
  })
  .strict();
export type TakeoverState = z.infer<typeof takeoverStateSchema>;

/**
 * `session.takeover` event payload — presentation over the SAME monotonic
 * session event log; emitting it never mutates ownership by itself.
 */
export const takeoverEventSchema = takeoverStateSchema.extend({
  type: z.literal('session.takeover'),
  at: isoTimestampSchema
});
export type TakeoverEvent = z.infer<typeof takeoverEventSchema>;

/**
 * Where a run currently executes, for display only — never a scheduling
 * input. `stale` marks a report older than the serving side's freshness
 * window, computed server-side.
 */
export const executionLocationSchema = z
  .object({
    entry: executionEntrySchema,
    deviceLabel: z.optional(z.string()),
    reportedAt: isoTimestampSchema,
    stale: z.boolean()
  })
  .strict();
export type ExecutionLocation = z.infer<typeof executionLocationSchema>;

/** Unified connector directory. Private provider credentials never enter this DTO. */
const managedConnectionFields = {
  connectionId: z.uuidv7(),
  connectorId: z.string().min(1),
  // Read-side compatibility for authoritative account IDs persisted by migration 0079.
  // This DTO neither allocates accounts nor accepts client assertions of ownership.
  ownerAccountId: z.union([z.uuidv7(), z.string().regex(/^acct:[A-Za-z0-9_-]{1,200}$/)]).optional(),
  ownerId: z.uuidv7().optional(),
  visibility: z.enum(['personal', 'organization']),
  accountLabel: z.string(),
  grantedOperations: z.array(z.string()),
  status: z.enum(['pending', 'active', 'degraded', 'revoked', 'expired']),
  connectedAt: z.string(),
  expiresAt: z.string().nullable(),
  authorizationMethod: z
    .enum(['oauth', 'access-token', 'bearer', 'app-password', 'provider-authorization'])
    .optional()
};
export const managedConnectionSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ ...managedConnectionFields, kind: z.literal('service') }),
    z.strictObject({
      ...managedConnectionFields,
      kind: z.literal('device'),
      device: z.strictObject({
        direction: z.enum(['inbound', 'outbound']),
        peer: z.strictObject({
          kind: z.enum(['desktop', 'web', 'cloud', 'mobile', 'device']),
          label: z.string()
        }),
        credentialGeneration: z.number().int().nonnegative(),
        lastSeenAt: z.string()
      })
    })
  ])
  .refine((value) => Boolean(value.ownerId) !== Boolean(value.ownerAccountId), {
    message: '连接必须且只能指定一个所有者'
  });
export const connectionsListSchema = z.strictObject({
  connections: z.array(managedConnectionSchema)
});
/** Both generations share the account directory during migration. */
export const connectionDirectorySchema = connectionsListSchema.extend({
  connections: z.array(
    z.union([
      managedConnectionSchema,
      connectionIndexViewSchema.extend({ providerTitle: z.string().nullable().optional() })
    ])
  )
});
export type ManagedConnection = z.infer<typeof managedConnectionSchema>;
