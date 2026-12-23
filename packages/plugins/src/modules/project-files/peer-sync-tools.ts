import { memoryScopeRefSchema } from '@keeco/contracts';
import { z } from 'zod';
import type { Plugin } from '@keeco/cordis';
import { sessionToolContext } from '../tool-context.js';
import { ownBuiltinTools } from '../owned-tools.js';
import type { BuiltinToolContribution } from '../types.js';
import type { PeerFileAuthority } from './peer-tools.js';

import type { PeerSyncCommands } from '../../libraries/workspace/peers.js';
export type { PeerSyncCommands } from '../../libraries/workspace/peers.js';
export function createPeerSyncPlugin(
  service: PeerSyncCommands,
  authority: PeerFileAuthority
): Plugin.Object {
  return {
    name: 'keeco-peer-sync',
    inject: ['peerConnections'],
    provide: ['peerSync'],
    apply(ctx) {
      const tools: BuiltinToolContribution[] = (
        ['grants', 'pull', 'read', 'content', 'import'] as const
      ).map((action) => ({
        id: `device.sync.${action}`,
        description:
          action === 'import'
            ? 'Import an explicitly allowed source document, artifact, session history or memory as an independent local resource with a new authoritative ID and provenance. Memory requires an empty writable targetScope (default: personal) and starts disabled. Session attachments need their own artifact content and independent-import grants; missing grants refuse import. A source version conflict requires pull and retry. Never replays historical tasks.'
            : action === 'content'
              ? 'Receive the selected replica document, artifact, session history or memory content through the original resumable material service. Resume with the same arguments. Session attachment bytes require separate artifact content grants; inspect availability and missingAttachments. A source version conflict requires pull and retry.'
              : action === 'grants'
                ? 'Discover explicit resource sync grants from a paired device. Does not grant access.'
                : action === 'pull'
                  ? 'Fetch one authorized snapshot or incremental page into a read-only replica. Resume by invoking with the same pairingId and grantId. Metadata availability never implies complete content. Does not execute historical tasks or change resource authority.'
                  : 'Read the authorized metadata replica. Rechecks source permissions; unavailable or incomplete content must not be treated as complete.',
        schema: z
          .object({
            pairingId: z.uuidv7(),
            ...(action === 'grants' ? {} : { grantId: z.uuidv7() }),
            ...(['content', 'import'].includes(action) ? { resourceId: z.uuidv7() } : {}),
            ...(action === 'import' ? { targetScope: memoryScopeRefSchema.optional() } : {})
          })
          .strict(),
        sideEffect: ['pull', 'content', 'import'].includes(action) ? 'idempotent' : 'none',
        parallelRead: false,
        executionTimeoutMs: 60000,
        async run(args, run, signal, dispatch) {
          const context = sessionToolContext(run, dispatch);
          const actor = await authority(run, `device.sync.${action}`, args, context.callId);
          const assert = async () => {
            signal?.throwIfAborted();
            const live = await authority(run, `device.sync.${action}`, args, context.callId);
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
      ctx.provide('peerSync', { service, tools: ownBuiltinTools(ctx, tools) });
      ctx.effect(() => ctx.peerConnections.service.attachSync(service));
    }
  };
}
