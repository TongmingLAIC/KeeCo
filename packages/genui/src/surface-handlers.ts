import { createHash } from 'node:crypto';
import {
  canonicalActionParams,
  type SurfaceActionHandler,
  type SurfaceActionHandlerInput
} from './surfaces.js';
import type { SessionActorRef } from '@keeco/session';
import type { SessionService } from '@keeco/session';
import type { SessionDelegation } from '@keeco/session';
import type { SessionFork } from '@keeco/session';
import type { SessionResources, ValidationSnapshotEntry } from '@keeco/session';
import type { SessionDelivery } from '@keeco/session';
import type { SessionStore } from '@keeco/session';

/**
 * G4 document change seam: the narrow port the document OWNER adapts to at
 * the composition root (the session package never imports the document
 * package). `patch` is the full replacement text; `baseVersionRef` is the
 * version the actor last saw. The owner commits under CAS on that base — a
 * concurrent successor surfaces as an honest conflict for re-submission,
 * never a silent overwrite (handoff: 文本修改使用 baseVersion 与 patch；
 * 人工/智能体并发时明确采纳；不得静默覆盖新版本).
 */
export interface SessionDocumentChangePort {
  commit(input: {
    tenantId: string;
    actor: SessionActorRef;
    resourceId: string;
    baseVersionRef: string;
    patch: string;
    idempotencyKey: string;
  }): Promise<
    | { outcome: 'committed'; versionRef: string; digest: string }
    | { outcome: 'conflict' }
    | { outcome: 'not_found' }
    | { outcome: 'refused'; message: string }
  >;
  /** The persisted effect of this exact key, if the owner recorded one. */
  receipt(input: {
    tenantId: string;
    actor: SessionActorRef;
    resourceId: string;
    idempotencyKey: string;
  }): Promise<{ versionRef: string; digest: string } | null>;
}

/**
 * Production GenUI actions. Each kind reuses ONE existing owner — there is
 * no generic "execute arbitrary function" entry. Owners gate roles
 * themselves; replaySafe is only ever set where the effect owner binds the
 * idempotency key or the durable fact itself is the receipt.
 */
export function createGenuiActionHandlers(options: {
  sessions: SessionService;
  questions: SessionDelegation;
  workspaceId: string;
  /** Read-only event access for receipt-style reconcile. */
  store?: SessionStore;
  /** G4 owners — an absent owner leaves its action kinds unadmitted. */
  fork?: SessionFork;
  resources?: SessionResources;
  /** Lazy: the API wires delivery after the handler map (composition order). */
  delivery?: () => SessionDelivery | undefined;
  documents?: SessionDocumentChangePort;
  documentAccess?: <T>(
    action: SurfaceActionHandlerInput,
    phase: 'commit' | 'receipt',
    work: () => Promise<T>
  ) => Promise<T>;
}): ReadonlyMap<string, SurfaceActionHandler> {
  const input: SurfaceActionHandler = async (action) => {
    if (action.actor.type !== 'human') return { error: 'human_response_required' };
    const text = action.params['text'];
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 20_000 ||
      Object.keys(action.params).some((key) => key !== 'text')
    )
      return { error: 'invalid_input' };
    const { accountAuthentication } = (action.actor.authorityCeiling ?? {}) as {
      accountAuthentication?: unknown;
    };
    const accepted = await options.sessions.submit(
      { tenantId: action.tenantId, workspaceId: options.workspaceId },
      {
        type: 'service',
        id: `surface:${action.surfaceId}`,
        authorityCeiling: {
          ...(accountAuthentication ? { accountAuthentication } : {}),
          tenantId: action.tenantId,
          // This is an admitted human response, not a scheduled automation.
          // Keep the surface as event attribution and its token as the replay key.
          trigger: 'surface-response',
          onBehalfOf: { userId: action.actor.id, source: 'http-session' }
        }
      },
      { submissionToken: action.idempotencyKey, sessionId: action.sessionId, kind: 'advance', text }
    );
    return accepted.ok ? { inputRef: accepted.inputId } : { error: accepted.message };
  };
  input.replaySafe = true;
  input.reconcile = async (action) => {
    const status = await options.sessions.submissionStatus(
      action.tenantId,
      `surface:${action.surfaceId}`,
      action.idempotencyKey
    );
    return status.status === 'accepted' && status.sessionId === action.sessionId && status.inputId
      ? { inputRef: status.inputId }
      : null;
  };
  const control: SurfaceActionHandler = async (action) => {
    const body = action.params;
    if (
      !['stop', 'continue', 'cancel_queued'].includes(String(body['action'])) ||
      !Number.isSafeInteger(body['expectedControlRevision']) ||
      Number(body['expectedControlRevision']) < 0 ||
      Object.keys(body).some(
        (key) => !['action', 'expectedControlRevision', 'inputId', 'scope'].includes(key)
      ) ||
      (body['scope'] !== undefined && !['run', 'session'].includes(String(body['scope']))) ||
      (body['inputId'] !== undefined && typeof body['inputId'] !== 'string')
    )
      return { error: 'invalid_control' };
    const result = await options.sessions.control(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId,
      {
        controlToken: action.idempotencyKey,
        action: body['action'] as 'stop' | 'continue' | 'cancel_queued',
        expectedControlRevision: Number(body['expectedControlRevision']),
        ...(typeof body['inputId'] === 'string' ? { inputId: body['inputId'] } : {}),
        ...(body['scope'] ? { scope: body['scope'] as 'run' | 'session' } : {})
      }
    );
    return result.ok ? { inputRef: action.idempotencyKey } : { error: result.code };
  };
  control.replaySafe = true;
  control.reconcile = async (action) =>
    (await options.sessions.confirmControl(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId,
      action.idempotencyKey
    ))
      ? { inputRef: action.idempotencyKey }
      : null;
  const answer: SurfaceActionHandler = async (action) => {
    if (
      typeof action.params['questionId'] !== 'string' ||
      !('answer' in action.params) ||
      Object.keys(action.params).some((key) => !['questionId', 'answer'].includes(key))
    )
      return { error: 'invalid_answer' };
    const result = await options.questions.answer(
      { tenantId: action.tenantId, workspaceId: options.workspaceId },
      action.actor,
      action.sessionId,
      action.params['questionId'],
      { answer: action.params['answer'] }
    );
    return result.outcome === 'answered' || result.outcome === 'replay'
      ? {
          inputRef:
            ('followUpInputId' in result
              ? result.followUpInputId
              : result.question.followUpInputId) ?? result.question.questionId
        }
      : { error: result.outcome };
  };
  answer.replaySafe = true;
  answer.reconcile = async (action) => {
    const questions = await options.questions.listQuestions(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId
    );
    const question = questions?.find(
      (candidate) => candidate.questionId === action.params['questionId']
    );
    return question?.status === 'answered' &&
      canonicalActionParams(question.answer) === canonicalActionParams(action.params['answer'])
      ? { inputRef: question.followUpInputId ?? question.questionId }
      : null;
  };

  // ---- G4: branch adoption (owner: SessionFork.adopt) -------------------------------
  // The durable decision event IS the receipt: one id per (source, branch),
  // replayed verbatim by appendEvents dedup — same token, same params, one row.
  const branchAdopt: SurfaceActionHandler = async (action) => {
    if (!options.fork) return { error: 'owner_unavailable' };
    const forkSessionId = action.params['forkSessionId'];
    const note = action.params['note'];
    if (
      typeof forkSessionId !== 'string' ||
      !forkSessionId ||
      forkSessionId.length > 200 ||
      (note !== undefined && (typeof note !== 'string' || note.length > 500)) ||
      Object.keys(action.params).some((key) => !['forkSessionId', 'note'].includes(key))
    )
      return { error: 'invalid_input' };
    const adopted = await options.fork.adopt(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId,
      {
        forkSessionId,
        ...(note !== undefined ? { note } : {})
      }
    );
    return adopted.outcome === 'adopted'
      ? { inputRef: `branch:${forkSessionId}:adopted` }
      : { error: adopted.code };
  };
  branchAdopt.replaySafe = true;
  branchAdopt.reconcile = async (action) => {
    if (!options.store) return null;
    const forkSessionId = action.params['forkSessionId'];
    if (typeof forkSessionId !== 'string') return null;
    const eventId = `branch:${forkSessionId}:adopted`;
    // Bounded scan for the decision fact; a miss only re-runs the idempotent
    // owner, so the bound never trades correctness for latency.
    let afterSeq = -1;
    for (let page = 0; page < 20; page += 1) {
      const result = await options.store.listEvents(
        { tenantId: action.tenantId },
        action.sessionId,
        {
          afterSeq,
          limit: 500
        }
      );
      if (result.events.some((event) => event.eventId === eventId)) return { inputRef: eventId };
      if (result.events.length < 500) return null;
      afterSeq = result.lastSeq;
    }
    return null;
  };

  // ---- G4: resource parameter rebind (owner: SessionResources link/unlink) ----------
  // Carries the old link's relation/audience/sourceRef/provenance onto the
  // new fixed version, then unbinds the old one. Link-first ordering: a crash
  // between the two leaves BOTH versions active (recoverable by re-running or
  // by unbinding deliberately) — the reverse could leave neither.
  const resourceRebind: SurfaceActionHandler = async (action) => {
    if (!options.resources) return { error: 'owner_unavailable' };
    const linkId = action.params['linkId'];
    const resourceId = action.params['resourceId'];
    const versionRef = action.params['versionRef'];
    if (
      typeof linkId !== 'string' ||
      !linkId ||
      linkId.length > 200 ||
      typeof resourceId !== 'string' ||
      !resourceId ||
      resourceId.length > 200 ||
      typeof versionRef !== 'string' ||
      !versionRef ||
      versionRef.length > 200 ||
      Object.keys(action.params).some(
        (key) => !['linkId', 'resourceId', 'versionRef'].includes(key)
      )
    )
      return { error: 'invalid_input' };
    const visible = await options.resources.list(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId
    );
    if (!Array.isArray(visible)) return { error: visible.code };
    const current = visible.find((link) => link.linkId === linkId);
    if (!current) return { error: 'link_not_found' };
    if (current.unlinkedAt != null) return { error: 'link_unlinked' };
    if (current.resourceId === resourceId && current.versionRef === versionRef)
      return { inputRef: `resource:${current.linkId}:linked` };
    // Deterministic successor id from the action key: retries converge on
    // one row (the store also dedupes the natural key), and the linked event
    // id stays stable for appendEvents replay.
    const successorId = `rebind_${createHash('sha256').update(action.idempotencyKey).digest('hex').slice(0, 24)}`;
    const linked = await options.resources.link(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId,
      {
        linkId: successorId,
        relation: current.relation,
        resourceId,
        versionRef,
        sourceRef: current.sourceRef,
        audience: current.audience,
        ...(current.sourceInputSeq !== undefined ? { sourceInputSeq: current.sourceInputSeq } : {})
      }
    );
    if (linked.outcome === 'refused') return { error: linked.code };
    await options.resources.unlink(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId,
      linkId
    );
    return { inputRef: `resource:${linked.link.linkId}:linked` };
  };
  resourceRebind.replaySafe = true;
  resourceRebind.reconcile = async (action) => {
    if (!options.resources) return null;
    const linkId = action.params['linkId'];
    const resourceId = action.params['resourceId'];
    const versionRef = action.params['versionRef'];
    if (
      typeof linkId !== 'string' ||
      typeof resourceId !== 'string' ||
      typeof versionRef !== 'string'
    )
      return null;
    const links = await options.resources.list(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId
    );
    if (!Array.isArray(links)) return null;
    // The rebind is complete only when BOTH halves hold: the replaced link
    // is unbound AND the successor version is active under the SAME relation
    // — confirming a half-finished rebind would mint an accepted result while
    // the old version still steers the session.
    const replaced = links.find((link) => link.linkId === linkId);
    if (!replaced || replaced.unlinkedAt === null) return null;
    const done = links.find(
      (link) =>
        link.unlinkedAt === null &&
        link.resourceId === resourceId &&
        link.versionRef === versionRef &&
        link.relation === replaced.relation
    );
    return done ? { inputRef: `resource:${done.linkId}:linked` } : null;
  };

  // ---- G4: document change (owner: the document store via the narrow port) -----------
  // CAS on the base version the actor saw; the conflict is the honest answer
  // to concurrent human/agent edits, returned for explicit re-adoption.
  const documentChange: SurfaceActionHandler = async (action) => {
    if (!options.documents) return { error: 'owner_unavailable' };
    const resourceId = action.params['resourceId'];
    const baseVersionRef = action.params['baseVersionRef'];
    const patch = action.params['patch'];
    if (
      typeof resourceId !== 'string' ||
      !resourceId.startsWith('document:') ||
      resourceId.length > 200 ||
      typeof baseVersionRef !== 'string' ||
      !/^v[1-9][0-9]{0,15}$/.test(baseVersionRef) ||
      typeof patch !== 'string' ||
      patch.length === 0 ||
      patch.length > 500_000 ||
      Object.keys(action.params).some(
        (key) => !['resourceId', 'baseVersionRef', 'patch'].includes(key)
      )
    )
      return { error: 'invalid_input' };
    const commit = () =>
      options.documents!.commit({
        tenantId: action.tenantId,
        actor: action.actor,
        resourceId,
        baseVersionRef,
        patch,
        idempotencyKey: action.idempotencyKey
      });
    const committed = options.documentAccess
      ? await options.documentAccess(action, 'commit', commit)
      : await commit();
    if (committed.outcome === 'committed')
      return { inputRef: `${resourceId}@${committed.versionRef}` };
    return {
      error:
        committed.outcome === 'conflict'
          ? 'document_version_conflict'
          : committed.outcome === 'not_found'
            ? 'document_not_found'
            : committed.message
    };
  };
  // The owner binds key+digest atomically with the effect: a retry replays
  // the persisted receipt — replaySafe is proven, not assumed.
  documentChange.replaySafe = true;
  documentChange.reconcile = async (action) => {
    if (!options.documents) return null;
    const resourceId = action.params['resourceId'];
    if (typeof resourceId !== 'string') return null;
    const read = () =>
      options.documents!.receipt({
        tenantId: action.tenantId,
        actor: action.actor,
        resourceId,
        idempotencyKey: action.idempotencyKey
      });
    const receipt = options.documentAccess
      ? await options.documentAccess(action, 'receipt', read)
      : await read();
    return receipt ? { inputRef: `${resourceId}@${receipt.versionRef}` } : null;
  };

  // ---- G4: artifact validation (owner: SessionResources.recordValidation) ------------
  // Deterministic event id from the canonical input; the validation upsert
  // and the appendEvents replay make the effect idempotent per exact params.
  const artifactValidate: SurfaceActionHandler = async (action) => {
    if (!options.resources) return { error: 'owner_unavailable' };
    const resourceId = action.params['resourceId'];
    const versionRef = action.params['versionRef'];
    const state = action.params['state'];
    const validatedAgainst = action.params['validatedAgainst'];
    const failure = action.params['failure'];
    // Hoisted narrowing: a negated (a && b) inside the || chain below does not
    // narrow `state` for TypeScript, and the owner requires the verdict union.
    // The explicit annotation keeps the literal union from widening back to
    // string inside the digest input object. Values and key order unchanged.
    const verdict: 'verified' | 'failed' | null =
      state === 'verified' ? 'verified' : state === 'failed' ? 'failed' : null;
    const dependency = (value: unknown): value is ValidationSnapshotEntry =>
      value !== null &&
      typeof value === 'object' &&
      typeof (value as { toContentRef?: unknown }).toContentRef === 'string' &&
      typeof (value as { digest?: unknown }).digest === 'string';
    if (
      typeof resourceId !== 'string' ||
      !resourceId ||
      resourceId.length > 200 ||
      typeof versionRef !== 'string' ||
      !versionRef ||
      versionRef.length > 200 ||
      verdict === null ||
      !Array.isArray(validatedAgainst) ||
      validatedAgainst.length === 0 ||
      validatedAgainst.length > 64 ||
      !validatedAgainst.every(dependency) ||
      (failure !== undefined && (typeof failure !== 'string' || failure.length > 500)) ||
      Object.keys(action.params).some(
        (key) => !['resourceId', 'versionRef', 'state', 'validatedAgainst', 'failure'].includes(key)
      )
    )
      return { error: 'invalid_input' };
    // Key order must mirror the owner's digest input exactly (it serializes
    // this same object) so the event id — and therefore the replay — is
    // stable across retries.
    const validation = {
      resourceId,
      versionRef,
      state: verdict,
      validatedAgainst,
      ...(failure !== undefined ? { failure } : {})
    };
    const recorded = await options.resources.recordValidation(
      { tenantId: action.tenantId },
      action.actor,
      action.sessionId,
      validation
    );
    if (recorded.outcome === 'refused') return { error: recorded.code };
    return { inputRef: `validation:${resourceId}:${versionRef}` };
  };
  artifactValidate.replaySafe = true;
  artifactValidate.reconcile = async (action) => {
    if (!options.resources) return null;
    const resourceId = action.params['resourceId'];
    const versionRef = action.params['versionRef'];
    const state = action.params['state'];
    const validatedAgainst = action.params['validatedAgainst'];
    if (
      typeof resourceId !== 'string' ||
      typeof versionRef !== 'string' ||
      !Array.isArray(validatedAgainst)
    )
      return null;
    const existing = await options.resources.validation(
      { tenantId: action.tenantId },
      action.sessionId,
      resourceId,
      versionRef
    );
    return existing &&
      existing.state === state &&
      canonicalActionParams(existing.validatedAgainst) === canonicalActionParams(validatedAgainst)
      ? { inputRef: `validation:${resourceId}:${versionRef}` }
      : null;
  };

  // ---- G4: delivery decision (owner: SessionDelivery.approve) ------------------------
  // Approval is CAS'd by the owner and leaves a lookup-able receipt (status
  // + approvedBy + the deterministic approved event), so replay converges.
  const deliveryDecide: SurfaceActionHandler = async (action) => {
    const delivery = options.delivery?.();
    if (!delivery) return { error: 'owner_unavailable' };
    const manifestId = action.params['manifestId'];
    if (
      typeof manifestId !== 'string' ||
      !manifestId ||
      manifestId.length > 200 ||
      Object.keys(action.params).some((key) => key !== 'manifestId')
    )
      return { error: 'invalid_input' };
    // A surface in one session may never decide a manifest of another.
    const manifest = await delivery.get({ tenantId: action.tenantId }, action.actor, manifestId);
    if (!manifest || manifest.sessionId !== action.sessionId)
      return { error: 'manifest_not_found' };
    const decided = await delivery.approve({ tenantId: action.tenantId }, action.actor, manifestId);
    if (decided.outcome === 'approved') return { inputRef: `delivery:${manifestId}:approved` };
    if (decided.outcome === 'not_pending') {
      // Only reachable past draft/pending_approval — i.e. the approval
      // already happened. Re-read and converge on the recorded fact.
      const settled = await delivery.get({ tenantId: action.tenantId }, action.actor, manifestId);
      if (settled && settled.sessionId === action.sessionId && settled.approvedBy)
        return { inputRef: `delivery:${manifestId}:approved` };
      return { error: 'manifest_not_pending' };
    }
    return {
      error: decided.outcome === 'not_found' ? 'manifest_not_found' : decided.code
    };
  };
  deliveryDecide.replaySafe = true;
  deliveryDecide.reconcile = async (action) => {
    const delivery = options.delivery?.();
    if (!delivery) return null;
    const manifestId = action.params['manifestId'];
    if (typeof manifestId !== 'string') return null;
    const manifest = await delivery.get({ tenantId: action.tenantId }, action.actor, manifestId);
    // Approved-or-later: any status past the approval gate is the receipt.
    return manifest &&
      manifest.sessionId === action.sessionId &&
      manifest.status !== 'draft' &&
      manifest.status !== 'pending_approval'
      ? { inputRef: `delivery:${manifestId}:approved` }
      : null;
  };

  const handlers: Array<[string, SurfaceActionHandler]> = [
    ['session.input', input],
    ['session.control', control],
    ['session.question.answer', answer]
  ];
  if (options.fork && options.store) handlers.push(['session.branch.adopt', branchAdopt]);
  if (options.resources) {
    handlers.push(['session.resource.rebind', resourceRebind]);
    handlers.push(['session.artifact.validate', artifactValidate]);
  }
  if (options.documents) handlers.push(['session.document.change', documentChange]);
  if (options.delivery) handlers.push(['session.delivery.decide', deliveryDecide]);
  return new Map(handlers);
}
