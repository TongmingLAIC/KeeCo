import { personalDataOwnerId, type PersonalDataOwner } from '@keeco/identity';
import {
  memoryHandoffSnapshot,
  CoreMemoryError,
  type MemoryAuthorityHandoffPort
} from '@keeco/memory';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import type { OwnedHandoffStore, HandoffGovernancePort } from '@keeco/session';
import {
  LocalResourceHandoff,
  type HandoffActor,
  type ResourceHandoffPort
} from './local-resource-handoff.js';

export class LocalMemoryHandoff extends LocalResourceHandoff {
  constructor(deps: {
    store: OwnedHandoffStore;
    core(): { authorityHandoff: MemoryAuthorityHandoffPort<ScopedMemoryActor> };
    bindAccess(
      check: (actor: ScopedMemoryActor, id: string, write: boolean) => Promise<void>
    ): void;
    actor(
      actor?: HandoffActor,
      source?: ScopedMemoryActor
    ): Promise<(HandoffActor & PersonalDataOwner) | null>;
    nodeId(): string | null;
    governance: HandoffGovernancePort;
  }) {
    const principal = (actor: HandoffActor): ScopedMemoryActor => ({
      user: { id: actor.userId, tenantId: actor.tenantId }
    });
    const target = async (actor: HandoffActor) => {
      const current = await deps.actor(actor);
      if (!current || current.userId !== actor.userId || current.tenantId !== actor.tenantId)
        throw new CoreMemoryError('memory_denied');
      return { kind: 'personal' as const, id: personalDataOwnerId(current) };
    };
    const port = () => deps.core().authorityHandoff;
    const resources: ResourceHandoffPort = {
      bindAccess: (check) =>
        deps.bindAccess(async (actor, id, write) => {
          const current = await deps.actor(
            actor.user ? { tenantId: actor.user.tenantId, userId: actor.user.id } : undefined,
            actor
          );
          if (
            !current ||
            (actor.user &&
              (actor.user.id !== current.userId || actor.user.tenantId !== current.tenantId))
          )
            throw new CoreMemoryError('memory_denied');
          await check(current, id, write);
        }),
      coordinate: async (actor, id, work) =>
        port().coordinate(principal(actor), id, await target(actor), work),
      snapshot: (actor, id) => port().snapshot(principal(actor), id),
      assertVacant: async (actor, id) =>
        port().assertVacant(principal(actor), id, await target(actor)),
      stage: async (actor, id, transferId, snapshot) =>
        port().stage(principal(actor), id, transferId, snapshot, await target(actor)),
      activation: async (actor, id, transferId, digest) =>
        (await port().activation(principal(actor), id, transferId, digest)).map(
          ({ params, ...statement }) => ({
            ...statement,
            ...(params ? { params: [...params] } : {})
          })
        ),
      discard: (actor, transferId) => port().discard(principal(actor), transferId)
    };
    super({
      ...deps,
      kind: 'memory',
      resources,
      read: (actor, id) => port().read(principal(actor), id),
      describe: (_actor, id, snapshot) => {
        const body = memoryHandoffSnapshot(id, snapshot);
        return { revision: body.record.revision, dedup: body.commands.map((c) => c.commandId) };
      }
    });
  }
}
