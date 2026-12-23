/**
 * EC-06b cloud target anchor (A01 ruling 2026-10-18, contract §三.1).
 *
 * A delegation order carries only a tenant and a `sessionRef`. The cloud
 * target interprets `sessionRef` as "the session id visible INSIDE this
 * order's tenant" and resolves the execution subject from its own session
 * facts — never from wire fields. This module is that resolver:
 *
 *   - session missing, not `open`, or owned by an agent ⇒ no anchor (the
 *     target turns that into a durable `authority_ceiling` refusal);
 *   - `human` ⇒ `user`, `service` ⇒ `service` — the ONLY mapping from
 *     `SessionRecord` owner vocabulary to a delegable subject. The branches
 *     are explicit; an "anything but agent is a user" fallback would silently
 *     misclassify a future owner kind (and an unknown kind throws rather than
 *     guessing);
 *   - a READ failure propagates. Only "the target looked and there is no
 *     usable subject" is null; "the target could not look" must stay a
 *     transient `unavailable` so the order is retried, not terminally
 *     refused.
 *
 * The returned anchor is neutral (tenant/workspace/subject): execution-plane
 * fields such as `source` or `delegatedBy` belong to the composition adapter.
 * This package therefore imports no execution-plane or delegation module.
 */

import type { SessionStore } from './ports.js';

export interface DelegationSessionAnchor {
  readonly tenantId: string;
  readonly workspaceId: string;
  /** Delegable subject; an `agent`-owned session is readable but never one. */
  readonly subject: { readonly kind: 'user' | 'service'; readonly id: string };
}

export async function resolveDelegationSessionAnchor(
  sessions: Pick<SessionStore, 'getSession'>,
  input: { readonly tenantId: string; readonly sessionRef: string }
): Promise<DelegationSessionAnchor | null> {
  const session = await sessions.getSession({ tenantId: input.tenantId }, input.sessionRef);
  if (session === null || session.lifecycle !== 'open') return null;

  const base = { tenantId: session.tenantId, workspaceId: session.workspaceId };
  switch (session.ownerType) {
    case 'human':
      return { ...base, subject: { kind: 'user', id: session.ownerId } };
    case 'service':
      return { ...base, subject: { kind: 'service', id: session.ownerId } };
    case 'agent':
      return null;
    default:
      throw new Error(`Unknown session owner type: ${String(session.ownerType)}`);
  }
}
