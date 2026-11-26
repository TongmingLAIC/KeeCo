import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { PeerTrustError } from '@keeco/identity/portable';

export function directoryFailure(error: unknown): PeerSessionDirectoryGroup['state'] {
  return error instanceof PeerTrustError && [401, 403].includes(error.statusCode)
    ? 'blocked'
    : 'unavailable';
}

export function mergeDirectoryGroups(groups: PeerSessionDirectoryGroup[], kee = false) {
  const result = new Map<string, PeerSessionDirectoryGroup>();
  const rank = (actions: string[]) =>
    Number(actions.includes('input.submit')) * 100 + actions.length;
  for (const group of groups) {
    const previous = result.get(group.deviceId);
    if (!previous) {
      result.set(group.deviceId, { ...group, sessions: [...group.sessions] });
      continue;
    }
    for (const session of group.sessions) {
      const index = previous.sessions.findIndex(
        (item) =>
          item.id === session.id &&
          (!kee || (item.grantId === session.grantId && item.pairingId === session.pairingId))
      );
      // Select one actual grant; combining permissions would invent authority.
      if (index < 0) previous.sessions.push(session);
      else if (rank(session.actions) > rank(previous.sessions[index]!.actions))
        previous.sessions[index] = session;
    }
    const incomplete = [previous, group].some(
      (item) =>
        item.state === 'blocked' ||
        item.state === 'unavailable' ||
        item.sessionsState === 'partial' ||
        item.sessionsState === 'unavailable'
    );
    const empty = previous.sessionsState === 'empty' || group.sessionsState === 'empty';
    if (group.state === 'available') previous.state = 'available';
    else if (previous.state !== 'available' && group.state === 'checking')
      previous.state = 'checking';
    else if (previous.state === 'unavailable' && group.state === 'blocked')
      previous.state = 'blocked';
    previous.sessionsState = incomplete
      ? previous.sessions.length
        ? 'partial'
        : 'unavailable'
      : previous.sessions.length
        ? 'ready'
        : previous.state === 'available'
          ? empty
            ? 'empty'
            : 'not-shared'
          : undefined;
  }
  for (const group of result.values())
    group.sessions.sort(
      (a, b) =>
        (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0) ||
        a.id.localeCompare(b.id)
    );
  return [...result.values()];
}

/** Legacy callers can read the complete directory without serial network timeouts. */
export async function mapDirectoryDevices<T, R>(items: T[], read: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await read(items[index]!);
      }
    })
  );
  return results;
}
