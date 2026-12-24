import { isSessionMaintenancePurpose } from '@keeco/plugins/composition/libraries/evidence/source-scopes';
import { shippedSessionToolRole } from './session-tool-roles.js';
import type { RunSessionContext } from '@keeco/agent-runtime/portable';

/** Current Session maintenance access. No Run, execution lease or tool grant is implied. */
import type {
  SessionMaintenanceSourceRequest,
  SessionMaintenanceEvidenceScope
} from '@keeco/plugins/composition/libraries/evidence/source-scopes';
export {
  isSessionMaintenancePurpose,
  type SessionMaintenanceSourceRequest,
  type SessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceAuthorizer
} from '@keeco/plugins/composition/libraries/evidence/source-scopes';
export type SessionMaintenanceSourceValidator = (
  request: SessionMaintenanceSourceRequest,
  signal?: AbortSignal
) => Promise<void>;

/** Missing source authority must not turn recognized derived material into plain text. */
export function hasProtectedSessionSources(sections: RunSessionContext['sections']): boolean {
  return sections.some((section) => {
    if (section.role === 'summary' || section.summarySource) return true;
    if (section.role !== 'notice') return false;
    try {
      const value: unknown = JSON.parse(section.text);
      return (
        !!value &&
        typeof value === 'object' &&
        ('trace' in value || 'traceReference' in value || 'historicalPlan' in value)
      );
    } catch {
      return false;
    }
  });
}

import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import {
  sessionToolEvidence,
  type SessionToolEvidence,
  type SessionSummarySource
} from '@keeco/agent-runtime/portable';
import {
  contentSourceInputSeq,
  derivationSourceAllowed,
  readingPositionOf,
  sessionItemEvidence
} from '@keeco/session/portable';
import type { SessionEvidenceOptions } from './session-evidence.js';
import {
  visitSessionSummarySources,
  sessionSummaryEvidenceMatches,
  type SessionSummaryToolSource
} from './session-summary-sources.js';

/** Original Session source proof, active only inside the resource owner's callback. */
const maintenanceScopes = new WeakMap<
  SessionMaintenanceEvidenceScope,
  {
    request: SessionMaintenanceSourceRequest;
    evidence: readonly SessionToolEvidence[];
  }
>();
/** Current reader lifetime for source selection. This proves no original application declaration. */
export function assertSessionMaintenanceRequestScope(
  scope: SessionMaintenanceEvidenceScope | undefined,
  request: SessionMaintenanceSourceRequest
): asserts scope is SessionMaintenanceEvidenceScope {
  const proof = scope && maintenanceScopes.get(scope);
  if (!scope?.active || !proof || !isDeepStrictEqual(proof.request, request))
    throw new Error('session_maintenance_source_scope_required');
}
export function assertSessionMaintenanceEvidenceScope(
  scope: SessionMaintenanceEvidenceScope | undefined,
  request: SessionMaintenanceSourceRequest,
  evidence: SessionToolEvidence
): asserts scope is SessionMaintenanceEvidenceScope {
  const proof = scope && maintenanceScopes.get(scope);
  if (
    !scope?.active ||
    !proof ||
    !isDeepStrictEqual(proof.request, request) ||
    !proof.evidence.some((entry) => isDeepStrictEqual(entry, evidence))
  )
    throw new Error('session_maintenance_source_scope_required');
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Implementation of the original SessionEvidenceReader's maintenance entry. */
export async function validateSessionMaintenanceEvidence(
  options: SessionEvidenceOptions,
  requested: SessionMaintenanceSourceRequest,
  signal?: AbortSignal,
  locator?: { runId: string; callId: string },
  ancestry: readonly string[] = []
): Promise<readonly SessionToolEvidence[]> {
  const request = structuredClone(requested);
  locator = locator ? structuredClone(locator) : undefined;
  ancestry = Object.freeze([...ancestry]);
  const principal = request.principal;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (!isDeepStrictEqual(requested, request))
      throw new Error('session_maintenance_context_changed');
  };
  if (
    !isSessionMaintenancePurpose(request.purpose) ||
    principal.subject.kind !== 'user' ||
    principal.peerAccess ||
    !principal.tenantId ||
    !principal.workspaceId ||
    !request.snapshotDigest ||
    !['members', 'owner'].includes(request.audience)
  )
    throw new Error('session_maintenance_context_required');
  const tenant = { tenantId: principal.tenantId };
  let audience: string | undefined;
  const position = async () => {
    assertCurrent();
    const session = await options.store.getSession(tenant, request.sessionId);
    if (!session || session.lifecycle !== 'open' || session.workspaceId !== principal.workspaceId)
      throw new Error('session_maintenance_access_denied');
    const members = await options.store.listMemberships(tenant, request.sessionId);
    const current = readingPositionOf(session, members, 'human', principal.subject.id);
    if (!current || current.audience !== 'owner' || current.historyFromInputSeq > 1)
      throw new Error('session_maintenance_access_denied');
    // Resource owners may authorize private material for this exact audience.
    // Remaining an owner is insufficient if recipients change during another
    // source callback or the final trace reads after that callback has closed.
    const currentAudience = JSON.stringify({
      session: [
        session.id,
        session.tenantId,
        session.workspaceId,
        session.ownerType,
        session.ownerId,
        session.policyRevision
      ],
      members: members
        .filter((member) => member.status === 'active')
        .map((member) =>
          JSON.stringify([
            member.id,
            member.principalType,
            member.principalId,
            member.role,
            member.historyGrant,
            member.historyFromInputSeq,
            member.policyRevision
          ])
        )
        .sort()
    });
    if (audience !== undefined && audience !== currentAudience)
      throw new Error('session_maintenance_audience_changed');
    audience = currentAudience;
    assertCurrent();
    return current;
  };
  await position();
  const items = new Map<string, string>();
  const loadItem = async (id: string) => {
    const current = await position();
    const rows = await options.store.listItems(tenant, request.sessionId, {
      afterSeq: -1,
      limit: 2,
      itemIds: [id]
    });
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.itemId !== id ||
      row.sessionId !== request.sessionId ||
      !derivationSourceAllowed(
        current,
        request.audience,
        row.audience,
        contentSourceInputSeq(row.payload)
      )
    )
      throw new Error('session_maintenance_source_unavailable');
    const fingerprint = sessionItemEvidence(row).fingerprint;
    if (items.has(id) && items.get(id) !== fingerprint)
      throw new Error('session_maintenance_source_changed');
    items.set(id, fingerprint);
    return { ...row, payload: record(row.payload) ? row.payload : {} };
  };
  const entries = new Map<string, SessionToolEvidence>();
  const sessionPlans = new Set<string>();
  const completeConsumers = new Set<string>();
  const readTool = async (
    expected: Pick<SessionSummaryToolSource, 'reference' | 'digest' | 'runId' | 'callId' | 'tool'>,
    claimed?: SessionToolEvidence,
    projectionOnly = false
  ) => {
    const item = await loadItem(expected.reference);
    if (
      item.kind !== 'call' ||
      item.parentItemId ||
      item.payload.kind === 'model' ||
      item.payload.runId !== expected.runId ||
      item.payload.callId !== expected.callId ||
      item.payload.tool !== expected.tool
    )
      throw new Error('session_maintenance_source_unavailable');
    const trace = await options.messages
      .createContextReader(principal.tenantId, request.sessionId, [expected])
      .getCall(expected.runId, expected.callId);
    const [verified] = sessionToolEvidence([
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({ traceReference: item.itemId, trace, truncated: false })
      }
    ]);
    if (
      !verified ||
      !sessionSummaryEvidenceMatches(expected, verified) ||
      (claimed &&
        (claimed.arguments !== verified.arguments ||
          claimed.toolCallId !== verified.toolCallId ||
          !isDeepStrictEqual(JSON.parse(claimed.content), JSON.parse(verified.content))))
    )
      throw new Error('session_maintenance_source_changed');
    const prior = entries.get(verified.reference);
    if (prior && !isDeepStrictEqual(prior, verified))
      throw new Error('session_maintenance_source_changed');
    entries.set(verified.reference, verified);
    if (!projectionOnly) completeConsumers.add(verified.reference);
    assertCurrent();
  };
  const loadSummary = async (source: SessionSummarySource | undefined, text?: string) => {
    if (!source || source.sessionId !== request.sessionId || !source.itemId || !source.fingerprint)
      throw new Error('session_summary_source_required');
    const row = await loadItem(source.itemId);
    if (
      row.kind !== 'notice' ||
      row.parentItemId ||
      row.payload.compacted !== true ||
      typeof row.payload.summary !== 'string' ||
      (text !== undefined && text !== row.payload.summary) ||
      sessionItemEvidence(row).fingerprint !== source.fingerprint
    )
      throw new Error('session_summary_changed_or_unavailable');
    return row;
  };
  if (locator) {
    const itemIds = [`call:${locator.callId}`, `native-call:${locator.runId}:${locator.callId}`];
    const candidates = await options.store.listItems(tenant, request.sessionId, {
      afterSeq: -1,
      limit: 3,
      itemIds
    });
    const matches = candidates.filter(
      (item) =>
        itemIds.includes(item.itemId) &&
        item.sessionId === request.sessionId &&
        item.kind === 'call' &&
        !item.parentItemId &&
        record(item.payload) &&
        item.payload.kind !== 'model' &&
        item.payload.runId === locator!.runId &&
        item.payload.callId === locator!.callId
    );
    if (matches.length !== 1) throw new Error('session_maintenance_source_unavailable');
    // The original item and current audience are checked before reading its trace.
    const item = await loadItem(matches[0]!.itemId);
    const trace = await options.messages
      .createContextReader(principal.tenantId, request.sessionId, [locator])
      .getCall(locator.runId, locator.callId);
    const [entry] = sessionToolEvidence([
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({ traceReference: item.itemId, trace, truncated: false })
      }
    ]);
    if (!entry || entry.runId !== locator.runId || entry.callId !== locator.callId)
      throw new Error('session_maintenance_source_unavailable');
    await readTool(entry, entry);
  }
  for (const section of locator ? [] : request.sections) {
    if (section.role === 'summary') {
      await visitSessionSummarySources(section, loadSummary, readTool, signal);
      continue;
    }
    if (section.summarySource) throw new Error('session_summary_source_required');
    if (section.role !== 'notice') continue;
    let wrapper: unknown;
    try {
      wrapper = JSON.parse(section.text);
    } catch {
      wrapper = null;
    }
    if (
      record(wrapper) &&
      record(wrapper.historicalPlan) &&
      typeof wrapper.traceReference === 'string'
    ) {
      const plan = wrapper.historicalPlan;
      if (typeof plan.runId !== 'string' || typeof plan.callId !== 'string')
        throw new Error('session_maintenance_source_unverifiable');
      const item = await loadItem(wrapper.traceReference);
      if (
        item.kind !== 'call' ||
        item.parentItemId ||
        item.payload.kind === 'model' ||
        item.payload.runId !== plan.runId ||
        item.payload.callId !== plan.callId ||
        !['agent.plan', 'agent.finish'].includes(String(item.payload.tool))
      )
        throw new Error('session_maintenance_source_unverifiable');
      const trace = await options.messages
        .createContextReader(principal.tenantId, request.sessionId, [
          { runId: plan.runId, callId: plan.callId }
        ])
        .getCall(plan.runId, plan.callId);
      const receipt = record(trace) && record(trace.result) ? trace.result : null;
      const value = receipt && record(receipt.value) ? receipt.value : receipt;
      if (
        !record(trace) ||
        !['agent.plan', 'agent.finish'].includes(String(trace.tool)) ||
        trace.outcome !== 'succeeded' ||
        !Array.isArray(value?.steps) ||
        !value.steps.length ||
        !isDeepStrictEqual(wrapper, {
          historicalPlan: { runId: trace.runId, callId: trace.callId, steps: value.steps },
          traceReference: wrapper.traceReference
        })
      )
        throw new Error('session_maintenance_source_unverifiable');
      const [entry] = sessionToolEvidence([
        {
          ...section,
          text: JSON.stringify({ traceReference: wrapper.traceReference, trace, truncated: false })
        }
      ]);
      if (!entry) throw new Error('session_maintenance_source_unverifiable');
      await readTool(entry, entry, true);
      sessionPlans.add(entry.reference);
      continue;
    }
    const selected = sessionToolEvidence([section]);
    if (hasProtectedSessionSources([section]) && selected.length !== 1)
      throw new Error('session_maintenance_source_unverifiable');
    for (const entry of selected) await readTool(entry, entry);
  }
  const originals = structuredClone([...entries.values()]);
  assertCurrent();
  let active = true;
  const listeners = new Set<() => void>();
  const sourceScope: SessionMaintenanceEvidenceScope = Object.freeze({
    kind: 'session-maintenance-evidence-scope' as const,
    get active() {
      return active && !signal?.aborted;
    },
    onDispose(callback: () => void) {
      if (!active || signal?.aborted) callback();
      else listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    }
  });
  const revoke = () => {
    active = false;
    maintenanceScopes.delete(sourceScope);
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* All remaining lifecycle guards must still close. */
      }
    }
    listeners.clear();
  };
  maintenanceScopes.set(sourceScope, {
    request: structuredClone(request),
    evidence: structuredClone(originals)
  });
  signal?.addEventListener('abort', revoke, { once: true });
  try {
    assertCurrent();
    const callbackRequest = structuredClone(request),
      callbackEntries = structuredClone(originals);
    const decisions = options.authorizeMaintenanceSources
      ? await options.authorizeMaintenanceSources(
          callbackRequest,
          callbackEntries,
          signal,
          sourceScope,
          ancestry
        )
      : originals.map(() => 'unsupported' as const);
    if (
      !isDeepStrictEqual(callbackRequest, request) ||
      !isDeepStrictEqual(callbackEntries, originals)
    )
      throw new Error('session_maintenance_context_changed');
    if (
      decisions.length !== originals.length ||
      decisions.some(
        (value, index) =>
          value !== true &&
          !(
            value === 'unsupported' &&
            (shippedSessionToolRole(originals[index]!.tool) === 'humanInput' ||
              (sessionPlans.has(originals[index]!.reference) &&
                !completeConsumers.has(originals[index]!.reference)))
          )
      )
    )
      throw new Error('session_maintenance_source_denied');
  } finally {
    revoke();
    signal?.removeEventListener('abort', revoke);
  }
  for (const entry of originals) await readTool(entry, entry, true);
  for (const id of items.keys()) await loadItem(id);
  await position();
  assertCurrent();
  return structuredClone(originals);
}
