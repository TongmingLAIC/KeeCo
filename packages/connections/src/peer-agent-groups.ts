import {
  PeerCredentialSchema,
  PeerGrantViewSchema,
  starmapAgentGroupSchema,
  type PeerAgentGroupsView,
  type StarmapAgentGroup
} from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { PeerTrustError, type PeerPair } from '@keeco/identity/portable';
import { z } from 'zod';
import type { PeerConnectionsCore } from './peer-connections-core.js';

const cursor = z.strictObject({
  groupId: z.uuidv7(),
  version: z.number().int().positive(),
  offset: z.number().int().nonnegative()
});
export const groupPageRequest = z.strictObject({
  version: z.literal(1),
  resourceId: z.uuidv7(),
  cursor: cursor.nullable()
});
const groupPage = z.strictObject({
  groups: z.array(starmapAgentGroupSchema),
  next: cursor.nullable()
});
type Cursor = z.infer<typeof cursor>;

export function agentGroupPage(
  directory: StarmapAgentGroup[],
  after: Cursor | null
): z.infer<typeof groupPage> {
  const groups: StarmapAgentGroup[] = [];
  let remainingBytes = 60000;
  const ordered = [...directory].sort((left, right) => left.id.localeCompare(right.id));
  const start = after ? ordered.findIndex((entry) => entry.id === after.groupId) : 0;
  if (after && (start < 0 || ordered[start]?.version !== after.version))
    throw new PeerTrustError('peer_directory_changed', 409);
  for (let i = start; i < ordered.length; i++) {
    const entry = ordered[i]!;
    const offset = i === start ? (after?.offset ?? 0) : 0;
    const part = { ...entry, members: [] as StarmapAgentGroup['members'] };
    const headerBytes = utf8ByteLength(JSON.stringify(part)) + 1;
    if (headerBytes > remainingBytes && groups.length)
      return { groups, next: { groupId: entry.id, version: entry.version, offset } };
    remainingBytes -= headerBytes;
    if (offset > entry.members.length) throw new PeerTrustError('peer_directory_changed', 409);
    for (let m = offset; m < entry.members.length; m++) {
      const member = entry.members[m]!;
      const bytes = utf8ByteLength(JSON.stringify(member)) + 1;
      if (bytes > remainingBytes) {
        if (part.members.length) groups.push(part);
        if (!groups.length) throw new PeerTrustError('peer_response_too_large', 413);
        return { groups, next: { groupId: entry.id, version: entry.version, offset: m } };
      }
      remainingBytes -= bytes;
      part.members.push(member);
    }
    groups.push(part);
  }
  return { groups, next: null };
}

export async function readPeerAgentGroups(
  service: PeerConnectionsCore,
  pair: PeerPair,
  signal: AbortSignal
): Promise<PeerAgentGroupsView> {
  const action = 'agent-groups.read';
  const hello = await service.grantCapabilities(pair, [action], signal);
  if (!hello.capabilities.includes(action)) return { state: 'unsupported', groups: [] };
  const grants = z
    .array(PeerGrantViewSchema)
    .max(100)
    .parse(
      await service.call(
        pair,
        '/v1/grants',
        { version: 1, pairingId: pair.id, action },
        undefined,
        false,
        signal
      )
    );
  const grant = grants.find(
    (item) =>
      item.action === action &&
      !item.revoked &&
      item.resourceId === pair.peerDeviceId &&
      item.pairingId === pair.id
  );
  if (!grant) return { state: 'not-shared', groups: [] };
  const credential = PeerCredentialSchema.parse(
    await service.call(
      pair,
      '/v1/credentials',
      {
        version: 1,
        pairingId: pair.id,
        grantId: grant.id
      },
      undefined,
      false,
      signal
    )
  );
  if (
    credential.grantId !== grant.id ||
    credential.action !== action ||
    credential.resourceId !== pair.peerDeviceId
  )
    throw new PeerTrustError('peer_response_invalid', 502);
  const directory = new Map<string, StarmapAgentGroup>();
  let next: Cursor | null = null;
  do {
    const page = groupPage.parse(
      await service.call(
        pair,
        '/v1/resources/groups',
        {
          version: 1,
          resourceId: pair.peerDeviceId,
          cursor: next
        },
        credential.token,
        false,
        signal
      )
    );
    if (
      page.next &&
      (!page.groups.length ||
        (next &&
          (page.next.groupId < next.groupId ||
            (page.next.groupId === next.groupId && page.next.offset <= next.offset))))
    )
      throw new PeerTrustError('peer_response_invalid', 502);
    for (const group of page.groups) {
      const prior = directory.get(group.id);
      if (prior) {
        if (prior.version !== group.version || prior.name !== group.name)
          throw new PeerTrustError('peer_directory_changed', 409);
        prior.members.push(...group.members);
      } else directory.set(group.id, group);
    }
    next = page.next;
  } while (next);
  return { state: 'ready', groups: [...directory.values()] };
}
