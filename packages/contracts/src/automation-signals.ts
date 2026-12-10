export type AutomationSignalReader = (
  sql: string,
  params: string[]
) => Promise<Record<string, unknown>[]>;

export type OwnerAutomationSignal = (
  owner: { tenantId: string; userId: string; ownerId: string },
  now: Date,
  view: 'changes' | 'current'
) => Promise<readonly Record<string, unknown>[]>;

/** Who wrote a piece of content, from most to least trusted. */
export type ContentTrust = 'owner' | 'member' | 'external';

const trustOrder: readonly ContentTrust[] = ['owner', 'member', 'external'];

export function lowestTrust(levels: Iterable<ContentTrust>): ContentTrust {
  let lowest = 0;
  for (const level of levels) lowest = Math.max(lowest, trustOrder.indexOf(level));
  return trustOrder[lowest]!;
}

/** A record may only lower the trust its source declares; anything else it claims is ignored. */
export function recordTrust(source: ContentTrust, record: Record<string, unknown>): ContentTrust {
  const claimed = record['trust'];
  return claimed === 'member' || claimed === 'external' ? lowestTrust([source, claimed]) : source;
}

export interface OwnerSignalSource {
  trust: ContentTrust;
  read: OwnerAutomationSignal;
}
