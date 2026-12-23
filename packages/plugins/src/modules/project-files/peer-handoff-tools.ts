import { z } from 'zod';
import type { Plugin } from '@keeco/cordis';
import { sessionToolContext } from '../tool-context.js';
import { ownBuiltinTools } from '../owned-tools.js';
import type { BuiltinToolContribution } from '../types.js';
import type { PeerFileAuthority } from './peer-tools.js';

import type { PeerHandoffCommands } from '../../libraries/workspace/peers.js';
export type { PeerHandoffCommands } from '../../libraries/workspace/peers.js';
export function createPeerHandoffPlugin(
  service: PeerHandoffCommands,
  authority: PeerFileAuthority
): Plugin.Object {
  return {
    name: 'keeco-peer-handoff',
    inject: ['peerConnections'],
    provide: ['peerHandoff'],
    apply(ctx) {
      const tools: BuiltinToolContribution[] = (
        ['grants', 'receive', 'status', 'abort'] as const
      ).map((action) => ({
        id: `device.handoff.${action}`,
        description:
          action === 'grants'
            ? 'Discover explicit authority migration grants from a paired device. Ordinary sync or file grants do not permit migration.'
            : action === 'receive'
              ? 'Receive a specifically granted document authority, retaining its ID, full revision history, proposals and dedup receipts. Freezes and seals the source before activating the target. Retry the same arguments after interruption. Never copies identities, grants or runs.'
              : action === 'abort'
                ? 'Explicitly abort a prepared document handoff before source sealing. A sealed source cannot be reactivated or taken over by timeout.'
                : 'Inspect the original local handoff record for an authorized document transfer. A prepared snapshot is not active authority.',
        schema: z
          .object({
            pairingId: z.uuidv7(),
            ...(action === 'grants' ? {} : { grantId: z.uuidv7(), resourceId: z.uuidv7() })
          })
          .strict(),
        sideEffect: action === 'receive' || action === 'abort' ? 'idempotent' : 'none',
        parallelRead: false,
        executionTimeoutMs: 120000,
        async run(args, run, signal, dispatch) {
          const context = sessionToolContext(run, dispatch);
          const actor = await authority(run, `device.handoff.${action}`, args, context.callId);
          const assert = async () => {
            signal?.throwIfAborted();
            const live = await authority(run, `device.handoff.${action}`, args, context.callId);
            if (
              live.ownerId !== actor.ownerId ||
              live.tenantId !== actor.tenantId ||
              live.userId !== actor.userId
            )
              throw new Error('peer_execution_identity_changed');
          };
          const result = await service.execute(actor.ownerId, action, args, assert);
          await assert();
          return Array.isArray(result) ? { items: result } : (result as Record<string, unknown>);
        }
      }));
      ctx.provide('peerHandoff', { service, tools: ownBuiltinTools(ctx, tools) });
      ctx.effect(() => ctx.peerConnections.service.attachHandoff(service));
    }
  };
}
