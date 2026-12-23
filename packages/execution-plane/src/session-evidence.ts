import { shippedSessionToolRole } from './session-tool-roles.js';
import {
  visitSessionSummarySources,
  sessionSummaryEvidenceMatches,
  sessionEvidencePresentationMatches
} from './session-summary-sources.js';
import {
  validateSessionMaintenanceEvidence,
  type SessionMaintenanceSourceRequest,
  type SessionMaintenanceSourceAuthorizer
} from './session-maintenance-evidence.js';
import { sha256Hex } from '@keeco/contracts/sha256';
import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import {
  requireDefaultAgentRuntimeDeepEqual,
  sessionToolEvidence,
  runHistorySource,
  runHistorySourceFields,
  historyContentDigest,
  type RunToolEvidence,
  type RunHistorySource,
  type SessionToolEvidence,
  type SessionSummarySource
} from '@keeco/agent-runtime/portable';
import { evidencePage } from '@keeco/plugins/composition/evidence-page';
import { type ContextRunPort } from '@keeco/session';
import {
  contentSourceInputSeq,
  derivationSourceAllowed,
  readingPositionOf,
  sessionItemEvidence,
  type SessionItemEvidence,
  type SessionStore,
  type SessionProjectionStore
} from '@keeco/session/portable';

// Use the existing trusted host facility. Portable consumers retain the same
// JSON-domain fallback; each assertion still compares the current facts.
const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);

export interface SessionEvidenceOptions {
  /** Trusted storage boundary retaining original resource predicates until disclosure.
   * This neither grants access nor extends the short-lived source proof. */
  readInterval?<T>(task: () => Promise<T>): Promise<T>;
  authorizeMaintenanceSources?: SessionMaintenanceSourceAuthorizer;
  store: Pick<SessionStore, 'getSession' | 'listMemberships'> &
    Pick<SessionProjectionStore, 'listItems' | 'readItemEvidence'>;
  messages: Required<Pick<ContextRunPort, 'createContextReader'>>;
  /** Revalidate the ORIGINAL resource policy, including selection/delegation restrictions. */
  authorizeSources(
    run: RunHistorySource,
    evidence: readonly SessionToolEvidence[],
    signal?: AbortSignal,
    ancestry?: readonly string[],
    sourceScope?: SessionEvidenceSourceScope
  ): Promise<readonly (boolean | 'unsupported')[]>;
}

/** Proof of the reader's original Session/trace checks, not a resource grant.
 * Only valid inside the source authorization callback. Historical consumers
 * must still authenticate the original execution ledger and current policy. */
import type { SessionEvidenceSourceScope } from '@keeco/plugins/composition/libraries/evidence/source-scopes';
export type { SessionEvidenceSourceScope } from '@keeco/plugins/composition/libraries/evidence/source-scopes';
const sourceScopes = new WeakMap<
  SessionEvidenceSourceScope,
  {
    run: RunHistorySource;
    evidence: readonly SessionToolEvidence[];
  }
>();

export function assertSessionEvidenceSourceScope(
  scope: SessionEvidenceSourceScope | undefined,
  run: RunHistorySource,
  evidence: SessionToolEvidence
): asserts scope is SessionEvidenceSourceScope {
  const proof = scope && sourceScopes.get(scope);
  if (
    !scope?.active ||
    !proof ||
    !isDeepStrictEqual(proof.run, runHistorySourceFields(run)) ||
    !proof.evidence.some((original) => isDeepStrictEqual(original, evidence))
  )
    throw new Error('session_evidence_source_scope_required');
}

function snapshotSourceRun(requested: RunHistorySource) {
  const original = runHistorySource(requested);
  return {
    run: structuredClone(original),
    assertCurrent() {
      if (!isDeepStrictEqual(runHistorySourceFields(requested), original))
        throw new Error('session_evidence_context_changed');
    }
  };
}

function formatHistoricalCallResult(
  input: Record<string, unknown>,
  source: { sourceRunId: string; evidence: RunToolEvidence }
): Record<string, unknown> {
  const part = input.part ?? 'result';
  const material = part === 'result' ? source.evidence.result : source.evidence.arguments;
  if (!material) throw new Error('tool_arguments_unavailable');
  const contentDigest = historyContentDigest(material.content);
  if (input.expectedDigest !== undefined && input.expectedDigest !== contentDigest)
    throw new Error('tool_evidence_digest_mismatch');
  return evidencePage(material.content, input, undefined, {
    callId: source.evidence.callId,
    tool: source.evidence.tool,
    part,
    sourceRunId: source.sourceRunId,
    historical: true,
    contentDigest,
    encoding: material.encoding,
    rangeUnit: 'utf16-code-units'
  });
}

/** No cross-call cache: membership, receipt and source authority are re-read. */
export class SessionEvidenceReader {
  constructor(private readonly options: SessionEvidenceOptions) {}

  private async inReadInterval<T>(
    task: () => Promise<T>,
    signal: AbortSignal | undefined,
    assertCurrent: () => void
  ): Promise<T> {
    const result = await (this.options.readInterval ? this.options.readInterval(task) : task());
    // The storage fence itself awaits. Neither cancellation nor input drift
    // during that last wait may release an already materialized result.
    signal?.throwIfAborted();
    assertCurrent();
    return result;
  }

  /** Resolve only an original call already selected by the server's sealed Session history. */
  async readCall(
    run: RunHistorySource,
    callId: string,
    signal?: AbortSignal,
    accessRun: RunHistorySource = run
  ): Promise<{ sourceRunId: string; evidence: RunToolEvidence } | null> {
    signal?.throwIfAborted();
    const matches = sessionToolEvidence(run.input.sessionContext?.sections ?? []).filter(
      (entry) =>
        entry.runId !== run.id &&
        (entry.callId === callId ||
          entry.callId === `tool:${callId}` ||
          entry.toolCallId === callId)
    );
    if (matches.length === 0) return null;
    if (matches.length !== 1) throw new Error('tool_result_ambiguous');
    const source = matches[0]!;
    if (['agent.result', 'session.evidence.read'].includes(source.tool))
      throw new Error('tool_evidence_read_original_source');
    const originalPrincipal = run.input.principal;
    const currentPrincipal = accessRun.input.principal;
    // A later local request authenticates again. Only its verification timestamp
    // may differ; owner, device, channel and every other authority fact stay equal.
    // readDependency below still checks CURRENT membership and resource access.
    const samePrincipal =
      isDeepStrictEqual(originalPrincipal, currentPrincipal) ||
      (sameLocalOwnerExecutionAuthority(
        originalPrincipal?.localOwnerAuthentication,
        currentPrincipal?.localOwnerAuthentication
      ) &&
        isDeepStrictEqual(
          { ...originalPrincipal, localOwnerAuthentication: undefined },
          { ...currentPrincipal, localOwnerAuthentication: undefined }
        ));
    if (
      run.tenantId !== accessRun.tenantId ||
      run.workspaceId !== accessRun.workspaceId ||
      run.input.sessionContext?.sessionId !== accessRun.input.sessionContext?.sessionId ||
      !samePrincipal ||
      !isDeepStrictEqual(run.input.principal, run.binding?.principal)
    )
      throw new Error('session_evidence_access_denied');
    const verified =
      accessRun.id === run.id
        ? await this.read(run, source.reference, source.digest, signal)
        : await this.readDependency(accessRun, source, signal);
    if (!sessionEvidencePresentationMatches(source, verified))
      throw new Error('session_evidence_changed_or_unavailable');
    const receipt = JSON.parse(source.content) as { outcome?: unknown; result?: unknown };
    if (receipt.outcome !== 'succeeded') throw new Error('tool_result_not_successful');
    const result = JSON.stringify(receipt.result);
    if (result === undefined) throw new Error('tool_result_not_found');
    return {
      sourceRunId: verified.runId,
      evidence: {
        callId: verified.callId,
        tool: verified.tool,
        arguments: { content: source.arguments, encoding: 'stored-json' },
        result: { content: result, encoding: 'stored-json' }
      }
    };
  }

  /** One canonical representation used by tool dispatch and subsequent model-input guards. */
  async readCallResult(
    run: RunHistorySource,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    accessRun: RunHistorySource = run
  ): Promise<Record<string, unknown> | null> {
    const part = input.part ?? 'result';
    if (typeof input.callId !== 'string' || !['result', 'arguments'].includes(String(part)))
      throw new Error('tool_result_part_unsupported');
    const source = await this.readCall(run, input.callId, signal, accessRun);
    if (!source) return null;
    return formatHistoricalCallResult(input, source);
  }

  /** Null denotes an unsupported source policy; denial or drift fails the whole batch. */
  async readMany(
    run: RunHistorySource,
    references: readonly { reference: string; digest: string }[],
    signal?: AbortSignal
  ): Promise<(SessionToolEvidence | null)[]> {
    return this.readBound(
      run,
      references,
      signal,
      [],
      sessionToolEvidence(run.input.sessionContext?.sections ?? [])
    );
  }

  /** Current owner maintenance reads the same original Session/ledger evidence without a fabricated Run. */
  async validateMaintenance(
    request: SessionMaintenanceSourceRequest,
    signal?: AbortSignal
  ): Promise<void> {
    const originalRequest = structuredClone(request);
    return this.inReadInterval(
      async () => {
        await validateSessionMaintenanceEvidence(this.options, request, signal);
      },
      signal,
      () => {
        if (!isDeepStrictEqual(request, originalRequest))
          throw new Error('session_maintenance_context_changed');
      }
    );
  }

  /** Original Session dependency read under current maintenance access, never an access Run. */
  async readMaintenanceDependency(
    request: SessionMaintenanceSourceRequest,
    locator: { runId: string; callId: string },
    signal?: AbortSignal,
    ancestry: readonly string[] = []
  ): Promise<SessionToolEvidence> {
    const originalRequest = structuredClone(request);
    return this.inReadInterval(
      async () => {
        const entries = await validateSessionMaintenanceEvidence(
          this.options,
          request,
          signal,
          locator,
          ancestry
        );
        if (entries.length !== 1) throw new Error('session_maintenance_source_unavailable');
        return entries[0]!;
      },
      signal,
      () => {
        if (!isDeepStrictEqual(request, originalRequest))
          throw new Error('session_maintenance_context_changed');
      }
    );
  }

  async readMaintenanceCallResult(
    request: SessionMaintenanceSourceRequest,
    origin: RunHistorySource,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    ancestry: readonly string[] = []
  ): Promise<Record<string, unknown> | null> {
    request = structuredClone(request);
    origin = structuredClone(origin);
    input = structuredClone(input);
    const part = input.part ?? 'result';
    if (typeof input.callId !== 'string' || !['result', 'arguments'].includes(String(part)))
      throw new Error('tool_result_part_unsupported');
    const principal = origin.input.principal;
    if (
      origin.tenantId !== request.principal.tenantId ||
      origin.workspaceId !== request.principal.workspaceId ||
      origin.input.sessionContext?.sessionId !== request.sessionId ||
      principal?.subject.kind !== 'user' ||
      request.principal.subject.kind !== 'user' ||
      principal.subject.id !== request.principal.subject.id ||
      !isDeepStrictEqual(principal, origin.binding?.principal)
    )
      throw new Error('session_evidence_access_denied');
    const matches = sessionToolEvidence(origin.input.sessionContext.sections).filter(
      (entry) =>
        entry.runId !== origin.id &&
        (entry.callId === input.callId ||
          entry.callId === `tool:${input.callId}` ||
          entry.toolCallId === input.callId)
    );
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error('tool_result_ambiguous');
    const source = matches[0]!;
    if (['agent.result', 'session.evidence.read'].includes(source.tool))
      throw new Error('tool_evidence_read_original_source');
    const verified = await this.readMaintenanceDependency(request, source, signal, ancestry);
    if (!sessionEvidencePresentationMatches(source, verified))
      throw new Error('session_evidence_changed_or_unavailable');
    const receipt = JSON.parse(source.content) as { outcome?: unknown; result?: unknown };
    const result = JSON.stringify(receipt.result);
    if (receipt.outcome !== 'succeeded' || result === undefined)
      throw new Error('tool_result_not_successful');
    return formatHistoricalCallResult(input, {
      sourceRunId: verified.runId,
      evidence: {
        callId: verified.callId,
        tool: verified.tool,
        arguments: { content: source.arguments, encoding: 'stored-json' },
        result: { content: result, encoding: 'stored-json' }
      }
    });
  }

  /** Authenticate original summary records before following their original resource receipts. */
  async readSummarySources(
    requested: RunHistorySource,
    section: { text: string; summarySource?: SessionSummarySource },
    acceptsSource: (tool: string) => boolean,
    signal?: AbortSignal
  ): Promise<void> {
    const context = snapshotSourceRun(requested);
    const originalSection = structuredClone(section);
    return this.inReadInterval(
      async () => {
        const run = context.run;
        const sealed = run.input.sessionContext;
        const principal = run.input.principal;
        if (
          !sealed ||
          principal?.subject.kind !== 'user' ||
          !isDeepStrictEqual(principal, run.binding?.principal) ||
          principal.tenantId !== run.tenantId ||
          principal.workspaceId !== run.workspaceId
        )
          throw new Error('session_evidence_context_required');
        const scope = { tenantId: run.tenantId };
        const position = async () => {
          signal?.throwIfAborted();
          context.assertCurrent();
          if (!isDeepStrictEqual(section, originalSection))
            throw new Error('session_evidence_context_changed');
          const session = await this.options.store.getSession(scope, sealed.sessionId);
          if (
            !session ||
            session.workspaceId !== run.workspaceId ||
            session.lifecycle === 'tombstoned'
          )
            throw new Error('session_evidence_access_denied');
          const current = readingPositionOf(
            session,
            await this.options.store.listMemberships(scope, sealed.sessionId),
            'human',
            principal.subject.id
          );
          if (!current || !Number.isSafeInteger(sealed.sourceInputSeq) || sealed.sourceInputSeq < 0)
            throw new Error('session_evidence_access_denied');
          return {
            ...current,
            historyFromInputSeq: Math.max(current.historyFromInputSeq, sealed.sourceInputSeq)
          };
        };
        const nonempty = (value: unknown): value is string =>
          typeof value === 'string' && value.length > 0 && value.length <= 2048;
        const load = async (source: SessionSummarySource | undefined, text?: string) => {
          if (
            !source ||
            source.sessionId !== sealed.sessionId ||
            !nonempty(source.itemId) ||
            !nonempty(source.fingerprint)
          )
            throw new Error('session_summary_source_required');
          const current = await position();
          const items = await this.options.store.listItems(scope, sealed.sessionId, {
            afterSeq: -1,
            limit: 2,
            itemIds: [source.itemId]
          });
          const item = items[0];
          const payload =
            item?.payload && typeof item.payload === 'object'
              ? (item.payload as Record<string, unknown>)
              : {};
          if (
            items.length !== 1 ||
            !item ||
            item.itemId !== source.itemId ||
            item.sessionId !== source.sessionId ||
            item.kind !== 'notice' ||
            item.parentItemId ||
            payload.compacted !== true ||
            typeof payload.summary !== 'string' ||
            (text !== undefined && payload.summary !== text) ||
            sessionItemEvidence(item).fingerprint !== source.fingerprint ||
            !derivationSourceAllowed(
              current,
              'members',
              item.audience,
              contentSourceInputSeq(item.payload)
            )
          )
            throw new Error('session_summary_changed_or_unavailable');
          return { ...item, payload };
        };
        await visitSessionSummarySources(
          originalSection,
          load,
          async (entry) => {
            if (!acceptsSource(entry.tool)) return;
            const verified = await this.readDependency(run, entry, signal);
            if (!sessionSummaryEvidenceMatches(entry, verified))
              throw new Error('session_summary_changed_or_unavailable');
          },
          signal
        );
        await position();
        signal?.throwIfAborted();
        context.assertCurrent();
      },
      signal,
      () => {
        context.assertCurrent();
        if (!isDeepStrictEqual(section, originalSection))
          throw new Error('session_evidence_context_changed');
      }
    );
  }

  /** Server-side lineage lookup. A locator alone never grants access or bypasses the current history floor. */
  async readDependency(
    run: RunHistorySource,
    locator: { runId: string; callId: string },
    signal?: AbortSignal,
    ancestry: readonly string[] = []
  ): Promise<SessionToolEvidence> {
    const context = snapshotSourceRun(run);
    return this.inReadInterval(
      async () => {
        run = context.run;
        locator = structuredClone(locator);
        ancestry = [...ancestry];
        const sealed = run.input.sessionContext;
        const principal = run.input.principal;
        if (
          !sealed ||
          principal?.subject.kind !== 'user' ||
          !isDeepStrictEqual(principal, run.binding?.principal) ||
          principal.tenantId !== run.tenantId ||
          principal.workspaceId !== run.workspaceId
        )
          throw new Error('session_evidence_context_required');
        signal?.throwIfAborted();
        const scope = { tenantId: run.tenantId };
        const session = await this.options.store.getSession(scope, sealed.sessionId);
        if (
          !session ||
          session.workspaceId !== run.workspaceId ||
          session.lifecycle === 'tombstoned'
        )
          throw new Error('session_evidence_access_denied');
        const position = readingPositionOf(
          session,
          await this.options.store.listMemberships(scope, sealed.sessionId),
          'human',
          principal.subject.id
        );
        if (!position || !Number.isSafeInteger(sealed.sourceInputSeq) || sealed.sourceInputSeq < 0)
          throw new Error('session_evidence_access_denied');
        const itemIds = [
          `call:${locator.callId}`,
          `native-call:${locator.runId}:${locator.callId}`
        ];
        const items = this.options.store.readItemEvidence
          ? await this.options.store.readItemEvidence(scope, sealed.sessionId, itemIds)
          : (
              await this.options.store.listItems(scope, sealed.sessionId, {
                afterSeq: -1,
                limit: 3,
                itemIds
              })
            ).map((item) => sessionItemEvidence(item));
        const matches = items.filter(
          (item) =>
            itemIds.includes(item.itemId) &&
            item.sessionId === sealed.sessionId &&
            item.kind === 'call' &&
            !item.parentItemId &&
            item.payload.kind !== 'model' &&
            item.payload.runId === locator.runId &&
            item.payload.callId === locator.callId
        );
        if (
          matches.length !== 1 ||
          !derivationSourceAllowed(
            {
              ...position,
              historyFromInputSeq: Math.max(position.historyFromInputSeq, sealed.sourceInputSeq)
            },
            'members',
            matches[0]!.audience,
            contentSourceInputSeq(matches[0]!.payload)
          )
        )
          throw new Error('session_evidence_access_denied');
        signal?.throwIfAborted();
        const trace = await this.options.messages
          .createContextReader(run.tenantId, sealed.sessionId, [locator])
          .getCall(locator.runId, locator.callId);
        const entries = sessionToolEvidence([
          {
            role: 'notice',
            inputId: null,
            text: JSON.stringify({ traceReference: matches[0]!.itemId, trace, truncated: false })
          }
        ]);
        const entry = entries[0];
        if (
          entries.length !== 1 ||
          !entry ||
          entry.runId !== locator.runId ||
          entry.callId !== locator.callId
        )
          throw new Error('session_evidence_changed_or_unavailable');
        context.assertCurrent();
        const [verified] = await this.readBound(
          run,
          [{ reference: entry.reference, digest: entry.digest }],
          signal,
          ancestry,
          entries
        );
        if (!verified) throw new Error('session_evidence_source_unsupported');
        const after = this.options.store.readItemEvidence
          ? await this.options.store.readItemEvidence(scope, sealed.sessionId, [entry.reference])
          : (
              await this.options.store.listItems(scope, sealed.sessionId, {
                afterSeq: -1,
                limit: 2,
                itemIds: [entry.reference]
              })
            ).map((item) => sessionItemEvidence(item));
        if (after.length !== 1 || !isDeepStrictEqual(after[0], matches[0]))
          throw new Error('session_evidence_changed_or_unavailable');
        signal?.throwIfAborted();
        context.assertCurrent();
        return verified;
      },
      signal,
      context.assertCurrent
    );
  }

  private async readBound(
    run: RunHistorySource,
    references: readonly { reference: string; digest: string }[],
    signal: AbortSignal | undefined,
    ancestry: readonly string[],
    entries: readonly SessionToolEvidence[]
  ): Promise<(SessionToolEvidence | null)[]> {
    const context = snapshotSourceRun(run);
    return this.inReadInterval(
      async () => {
        run = context.run;
        references = structuredClone(references);
        entries = structuredClone(entries);
        ancestry = [...ancestry];
        const sealed = run.input.sessionContext;
        const principal = run.input.principal;
        if (
          !sealed ||
          !principal ||
          principal.subject.kind !== 'user' ||
          principal.tenantId !== run.tenantId ||
          principal.workspaceId !== run.workspaceId ||
          run.binding?.principal.subject.kind !== 'user' ||
          run.binding.principal.subject.id !== principal.subject.id ||
          run.binding.principal.tenantId !== run.tenantId ||
          run.binding.principal.workspaceId !== run.workspaceId
        )
          throw new Error('session_evidence_context_required');
        const scope = { tenantId: run.tenantId };
        const position = async () => {
          signal?.throwIfAborted();
          const session = await this.options.store.getSession(scope, sealed.sessionId);
          if (
            !session ||
            session.workspaceId !== run.workspaceId ||
            session.lifecycle === 'tombstoned'
          )
            throw new Error('session_evidence_access_denied');
          const memberships = await this.options.store.listMemberships(scope, sealed.sessionId);
          const current = readingPositionOf(session, memberships, 'human', principal.subject.id);
          if (!current || !Number.isSafeInteger(sealed.sourceInputSeq) || sealed.sourceInputSeq < 0)
            throw new Error('session_evidence_access_denied');
          return {
            ...current,
            historyFromInputSeq: Math.max(current.historyFromInputSeq, sealed.sourceInputSeq)
          };
        };
        const initialPosition = await position();
        const loadItems = async () => {
          const itemIds = references.map((entry) => entry.reference);
          const validate = (items: SessionItemEvidence[]) => {
            const seen = new Set<string>();
            for (const item of items) {
              if (
                !item.itemId ||
                seen.has(item.itemId) ||
                !itemIds.includes(item.itemId) ||
                item.sessionId !== sealed.sessionId ||
                typeof item.fingerprint !== 'string' ||
                !item.fingerprint
              )
                throw new Error('session_evidence_item_mismatch');
              seen.add(item.itemId);
            }
            return items;
          };
          if (this.options.store.readItemEvidence) {
            signal?.throwIfAborted();
            return validate(
              await this.options.store.readItemEvidence(scope, sealed.sessionId, itemIds)
            );
          }
          const items: SessionItemEvidence[] = [];
          let afterSeq = -1;
          for (;;) {
            signal?.throwIfAborted();
            const page = await this.options.store.listItems(scope, sealed.sessionId, {
              afterSeq,
              limit: 1000,
              itemIds
            });
            items.push(...page.map((item) => sessionItemEvidence(item)));
            if (page.length < 1000) break;
            const next = Number(page[page.length - 1]!.throughCursor);
            if (!Number.isSafeInteger(next) || next <= afterSeq)
              throw new Error('session_evidence_cursor_invalid');
            afterSeq = next;
          }
          return validate(items);
        };
        const items = await loadItems();
        const selected = references.map(({ reference, digest }) => {
          signal?.throwIfAborted();
          const matched = entries.filter(
            (entry) => entry.reference === reference && entry.digest === digest
          );
          if (matched.length !== 1 || matched[0]!.runId === run.id)
            throw new Error('session_evidence_not_in_snapshot');
          const evidence = matched[0]!;
          const item = items.find((entry) => entry.itemId === reference);
          const payload = item?.payload as Record<string, unknown> | undefined;
          if (
            !item ||
            item.kind !== 'call' ||
            item.parentItemId ||
            payload?.kind === 'model' ||
            payload?.runId !== evidence.runId ||
            payload.callId !== evidence.callId ||
            payload.tool !== evidence.tool ||
            !derivationSourceAllowed(
              initialPosition,
              'members',
              item.audience,
              contentSourceInputSeq(payload)
            )
          )
            throw new Error('session_evidence_access_denied');
          return { evidence, item };
        });
        const reader = this.options.messages.createContextReader(
          run.tenantId,
          sealed.sessionId,
          selected.map(({ evidence }) => ({ runId: evidence.runId, callId: evidence.callId }))
        );
        await Promise.all(
          selected.map(async ({ evidence }) => {
            const trace = (await reader.getCall(evidence.runId, evidence.callId)) as {
              runId?: string;
              callId?: string;
              tool?: string;
              outcome?: unknown;
              result?: unknown;
              reason?: unknown;
              invocation?: { id?: string; name?: string; arguments?: string };
            } | null;
            if (
              !trace ||
              trace.runId !== evidence.runId ||
              trace.callId !== evidence.callId ||
              trace.tool !== evidence.tool ||
              trace.invocation?.arguments !== evidence.arguments ||
              trace.invocation.name !== evidence.tool ||
              `history_${sha256Hex(
                JSON.stringify([trace.runId, trace.callId, trace.invocation.id])
              ).slice(0, 32)}` !== evidence.toolCallId ||
              !isDeepStrictEqual(JSON.parse(evidence.content), {
                outcome: trace.outcome,
                result: trace.result,
                ...(trace.reason ? { reason: trace.reason } : {})
              })
            )
              throw new Error('session_evidence_changed_or_unavailable');
          })
        );
        signal?.throwIfAborted();
        context.assertCurrent();
        let active = true;
        const listeners = new Set<() => void>();
        const sourceScope: SessionEvidenceSourceScope = Object.freeze({
          kind: 'session-evidence-source-scope' as const,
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
          sourceScopes.delete(sourceScope);
          for (const callback of listeners) {
            // One observer cannot prevent the remaining lifecycle fences closing.
            try {
              callback();
            } catch {
              /* The proof is already irrevocably closed. */
            }
          }
          listeners.clear();
        };
        sourceScopes.set(sourceScope, {
          run: runHistorySource(run),
          evidence: structuredClone(selected.map(({ evidence }) => evidence))
        });
        signal?.addEventListener('abort', revoke, { once: true });
        let sources: readonly (boolean | 'unsupported')[];
        try {
          signal?.throwIfAborted();
          sources = await this.options.authorizeSources(
            structuredClone(run),
            structuredClone(selected.map(({ evidence }) => evidence)),
            signal,
            ancestry,
            sourceScope
          );
        } finally {
          revoke();
          signal?.removeEventListener('abort', revoke);
        }
        context.assertCurrent();
        if (
          sources.length !== selected.length ||
          sources.some((source) => source !== true && source !== 'unsupported')
        )
          throw new Error('session_evidence_source_denied');
        const freshItems = await loadItems();
        const finalPosition = await position();
        const results = selected.map(({ evidence, item }, index) => {
          const freshItem = freshItems.find((entry) => entry.itemId === evidence.reference);
          if (!freshItem || !isDeepStrictEqual(freshItem, item))
            throw new Error('session_evidence_changed_or_unavailable');
          // Do not let a membership withdrawal during a slow source read grant one more read.
          if (
            !derivationSourceAllowed(
              finalPosition,
              'members',
              item.audience,
              contentSourceInputSeq(freshItem.payload)
            )
          )
            throw new Error('session_evidence_access_denied');
          // Question publication receipts are Session-owned. The checks above verify
          // their original trace, audience, history floor and current membership.
          // This is the original publication receipt, not a fabricated user answer.
          return sources[index] === 'unsupported' &&
            shippedSessionToolRole(evidence.tool) !== 'humanInput'
            ? null
            : evidence;
        });
        signal?.throwIfAborted();
        context.assertCurrent();
        return results;
      },
      signal,
      context.assertCurrent
    );
  }

  async read(run: RunHistorySource, reference: string, digest: string, signal?: AbortSignal) {
    const result = (await this.readMany(run, [{ reference, digest }], signal))[0];
    if (!result) throw new Error('session_evidence_source_unsupported');
    return result;
  }
}
