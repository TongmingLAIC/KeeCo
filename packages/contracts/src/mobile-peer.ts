import { z } from 'zod';
import {
  PeerPrepareSchema,
  PeerConfigureSchema,
  PeerCertificateRenewSchema,
  PeerJoinSchema,
  PeerRemoteJoinSchema,
  PeerNearbyVerifySchema,
  PeerLocalRefSchema,
  PeerDecisionSchema,
  PeerGrantSchema,
  PeerGrantRevokeSchema,
  PeerSessionCreateInputSchema,
  PeerSessionRequestSchema,
  PeerSessionDirectoryInputSchema
} from './peer-connections.js';
import { DeviceDiscoveryScanSchema } from './device-discovery.js';

/** Finite UI-to-trusted-owner commands; transport primitives never cross this bridge. */
export const mobilePeerCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.enum(['status', 'invite', 'cancel-invite', 'interfaces', 'remote-services']),
    input: z.strictObject({})
  }),
  z.strictObject({
    action: z.literal('sync-resources'),
    input: z.strictObject({
      resourceKind: z.literal('session'),
      cursor: z.string().min(1).max(16000).nullable().optional()
    })
  }),
  z.strictObject({ action: z.literal('renew-certificate'), input: PeerCertificateRenewSchema }),
  z.strictObject({ action: z.literal('prepare'), input: PeerPrepareSchema }),
  z.strictObject({ action: z.literal('configure'), input: PeerConfigureSchema }),
  z.strictObject({
    action: z.literal('preview'),
    input: PeerJoinSchema.extend({
      connectionId: PeerRemoteJoinSchema.shape.connectionId.optional()
    })
  }),
  z.strictObject({ action: z.literal('join'), input: PeerJoinSchema }),
  z.strictObject({ action: z.literal('remote-join'), input: PeerRemoteJoinSchema }),
  z.strictObject({
    action: z.literal('remote-configure'),
    input: PeerRemoteJoinSchema.omit({ code: true })
      .extend({
        pairingId: PeerLocalRefSchema.shape.pairingId,
        connectionId: PeerRemoteJoinSchema.shape.connectionId.nullable(),
        mode: z.literal('relay-only')
      })
      .refine((input) => input.connectionId !== null || !input.autoRenew)
  }),
  ...(
    ['sync', 'revoke', 'inspect', 'check-connection', 'resource-grants', 'agent-groups'] as const
  ).map((action) => z.strictObject({ action: z.literal(action), input: PeerLocalRefSchema })),
  z.strictObject({ action: z.literal('decide'), input: PeerDecisionSchema }),
  z.strictObject({ action: z.literal('nearby-verify'), input: PeerNearbyVerifySchema }),
  z.strictObject({ action: z.literal('discovery-scan'), input: DeviceDiscoveryScanSchema }),
  z.strictObject({ action: z.literal('grant'), input: PeerGrantSchema }),
  z.strictObject({ action: z.literal('revoke-grant'), input: PeerGrantRevokeSchema }),
  z.strictObject({
    action: z.literal('sessions-list'),
    input: PeerSessionDirectoryInputSchema.optional()
  }),
  z.strictObject({ action: z.literal('sessions-create'), input: PeerSessionCreateInputSchema }),
  z.strictObject({ action: z.literal('sessions-request'), input: PeerSessionRequestSchema })
]);
