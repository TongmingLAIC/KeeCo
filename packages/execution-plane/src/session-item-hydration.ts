import type { GenuiStore } from '@keeco/genui';
import type { RunRecord, CallRecord } from '@keeco/agent-runtime';
import type { SessionItemView } from '@keeco/contracts';
import { MAX_OUTPUT_RECOVERIES } from '@keeco/contracts/language-protocol';
import { projectSessionProcess, withSessionProcess } from '@keeco/session/process-projection';
import { sessionMemberFacts } from './session-member-participation.js';
import { reviewedApplicationDeclaration } from './session-call-permission.js';
import {
  legacyResultItemId,
  readLegacySessionModelMessage,
  readSessionAssistantMessage,
  sessionModelMessageItemId
} from './session-messages.js';
import type { CallCorrelationRecord } from '@keeco/harness';
import type {
  SessionAdmissionStore,
  SessionDelegationStore,
  SessionTenantScope
} from '@keeco/session/portable';
import type { SessionSenderDeviceLookup } from '@keeco/session';

type MessageRun = Pick<RunRecord, 'id' | 'tenantId' | 'output' | 'status' | 'failure'> & {
  input: { sessionContext?: { sessionId: string } };
  agentProfile?: { agentId: string; name: string; revisionId?: string } | null;
  sessionId?: string | null;
  runRole?: RunRecord['runRole'] | null;
  binding?: { graph?: unknown; principal?: { source?: string } } | null;
};
type LegacyMessageCall = Pick<CallRecord, 'id' | 'kind' | 'status' | 'result' | 'error'> &
  Partial<Pick<CallRecord, 'idempotencyKey' | 'runId'>>;
type NativeMessageCall = Pick<
  CallCorrelationRecord,
  'callId' | 'kind' | 'dispatchState' | 'receipt' | 'intent' | 'requestPurpose'
> &
  Partial<Pick<CallCorrelationRecord, 'runId'>>;

function textGeneration(call: LegacyMessageCall | NativeMessageCall, runId: string) {
  if (call.kind !== 'model' || (call.runId !== undefined && call.runId !== runId)) return;
  const result = ('callId' in call ? call.receipt?.result : call.result) as
    | {
        continuedFromCallId?: unknown;
        finish?: { kind: string };
        termination?: string;
        toolCalls?: unknown[];
        truncatedToolCall?: boolean;
      }
    | undefined;
  if (
    !result ||
    result.truncatedToolCall ||
    !Array.isArray(result.toolCalls) ||
    result.toolCalls.length ||
    ('callId' in call && call.receipt?.blocks?.some((block) => block.type === 'tool-call'))
  )
    return;
  return result;
}

export interface HydrationSources {
  senderDevice?: SessionSenderDeviceLookup;
  runs: {
    getRun(id: string): Promise<MessageRun | null>;
    /** Creation order, including the run's last call when hydrating an old settlement. */
    listCalls(id: string): Promise<readonly LegacyMessageCall[]>;
  };
  ledger: {
    loadCorrelations(id: string): Promise<readonly NativeMessageCall[]>;
    loadProgressCorrelations?(
      id: string,
      callIds: readonly string[]
    ): Promise<readonly NativeMessageCall[]>;
  };
  questions?: Pick<SessionDelegationStore, 'getQuestion'> &
    Partial<Pick<SessionDelegationStore, 'getDelegation'>>;
  admission: Pick<SessionAdmissionStore, 'getInput'>;
  resources: Pick<GenuiStore, 'getSurface'>;
  runBelongsToSession: (runId: string, sessionId: string) => Promise<boolean>;
}

/** Cache promises only within one authorized read, never across users or refreshes. */
function memoizeRead<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const pending = new Map<string, Promise<T>>();
  return (key) => {
    let value = pending.get(key);
    if (!value) {
      value = read(key);
      pending.set(key, value);
    }
    return value;
  };
}

export function hydrateSessionMessages(
  scope: SessionTenantScope,
  items: SessionItemView[],
  sources: {
    runs: {
      getSessionItemRun(tenantId: string, runId: string): Promise<MessageRun | null>;
      listCalls: HydrationSources['runs']['listCalls'];
    };
    ledger: HydrationSources['ledger'];
    admission: { getSessionItemInput: HydrationSources['admission']['getInput'] };
  }
) {
  const getRun = memoizeRead(async (id) => {
    const run = await sources.runs.getSessionItemRun(scope.tenantId, id);
    return run?.runRole === 'child' ? null : run;
  });
  return hydrateSessionItems(scope, items, {
    runs: { getRun, listCalls: (id) => sources.runs.listCalls(id) },
    ledger: sources.ledger,
    runBelongsToSession: async (id, sessionId) => (await getRun(id))?.sessionId === sessionId,
    admission: {
      getInput: async (scope, sessionId, inputId) => {
        const input = await sources.admission.getSessionItemInput(scope, sessionId, inputId);
        return input?.actorType === 'human' &&
          input.tenantId === scope.tenantId &&
          input.sessionId === sessionId &&
          input.id === inputId
          ? input
          : null;
      }
    },
    resources: { getSurface: async () => null }
  });
}

/** Native call details written before review status was projected still carry the declaration. */
function oldDeclarationDetail(value: unknown) {
  if (typeof value !== 'string' || !value.includes('"applicationDeclaration"')) return undefined;
  try {
    const detail = JSON.parse(value) as {
      applicationDeclaration?: { id?: unknown };
      permissionReview?: unknown;
    } | null;
    const id = detail?.applicationDeclaration?.id;
    return detail && detail.permissionReview === undefined && typeof id === 'string'
      ? { detail, id }
      : undefined;
  } catch {
    return undefined;
  }
}

function ownDelivery(event: unknown) {
  return (
    event === 'external.message.updated' ||
    event === 'plugin.delivery' ||
    event === 'application.delivery'
  );
}

function pageCallIds(items: SessionItemView[], run: MessageRun, sessionId: string) {
  const ids = new Set<string>();
  for (const item of items) {
    const payload = item.payload as Record<string, unknown> | null;
    if (item.sessionId !== sessionId || payload?.runId !== run.id) continue;
    const id = payload.callId;
    if (typeof id !== 'string') continue;
    if (item.kind === 'agent_message') {
      if (
        !ownDelivery(payload.lastEventType) &&
        item.itemId === sessionModelMessageItemId(run.id, id)
      )
        ids.add(id);
    } else if (item.kind === 'call' && item.itemId === `native-call:${run.id}:${id}`) {
      if (
        (run.runRole === 'child' &&
          item.parentItemId &&
          (payload.kind === 'model' || payload.tool === 'agent.finish')) ||
        (payload.kind === 'tool' &&
          !payload.externalActivity &&
          oldDeclarationDetail(payload.detail))
      )
        ids.add(id);
    }
  }
  return [...ids];
}

export async function hydrateSessionItems(
  scope: SessionTenantScope,
  items: SessionItemView[],
  sources: HydrationSources
): Promise<SessionItemView[]> {
  const getRun = memoizeRead((id) => sources.runs.getRun(id));
  const getFullCalls = memoizeRead((id) => sources.ledger.loadCorrelations(id));
  const pages = new Map<string, Promise<readonly NativeMessageCall[]>>();
  const getCalls = (run: MessageRun, sessionId: string) => {
    if (!sources.ledger.loadProgressCorrelations) return getFullCalls(run.id);
    const key = JSON.stringify([run.id, sessionId]);
    let calls = pages.get(key);
    if (!calls) {
      calls = sources.ledger.loadProgressCorrelations(run.id, pageCallIds(items, run, sessionId));
      pages.set(key, calls);
    }
    return calls;
  };
  const getLegacyCalls = memoizeRead((id) => sources.runs.listCalls(id));
  const getSurface = memoizeRead((id) => sources.resources.getSurface(scope, id));
  const bindings = new Map<string, Promise<boolean>>();
  const belongs = (runId: string, sessionId: string) => {
    const key = JSON.stringify([runId, sessionId]);
    let value = bindings.get(key);
    if (!value) {
      value = sources.runBelongsToSession(runId, sessionId);
      bindings.set(key, value);
    }
    return value;
  };
  const hydrate = async (item: SessionItemView): Promise<SessionItemView> => {
    if (item.contribution || item.requestedExecution) {
      item = { ...item };
      delete item.contribution;
      delete item.requestedExecution;
    }
    let payload = (item.payload ?? {}) as Record<string, unknown>;
    if (Object.hasOwn(payload, 'memberMessage') || Object.hasOwn(payload, 'continuedFromItemId')) {
      payload = { ...payload };
      delete payload.memberMessage;
      delete payload.continuedFromItemId;
      item = { ...item, payload };
    }
    if (
      item.kind === 'call' &&
      payload.lastEventType === 'delegation.updated' &&
      (!payload.participantKind ||
        !payload.participation ||
        (!payload.memberAgentId &&
          ['assigned', 'self'].includes(
            (payload.participation as { kind?: string })?.kind ?? ''
          ))) &&
      typeof payload.delegationId === 'string' &&
      item.itemId === 'delegation:' + payload.delegationId
    ) {
      const row = await sources.questions?.getDelegation?.(
        scope,
        item.sessionId,
        payload.delegationId
      );
      if (row && row.parentRunId === payload.parentRunId) {
        payload = { ...payload, ...sessionMemberFacts(row) };
        item = { ...item, payload };
      }
    }
    if (
      item.kind === 'agent_message' &&
      !payload['externalActivity'] &&
      Object.hasOwn(payload, 'reasoning')
    ) {
      payload = { ...payload, reasoning: '' };
      item = { ...item, payload };
    }
    if (
      item.kind === 'question' &&
      payload['answered'] === true &&
      !payload['answeredBy'] &&
      typeof payload['questionId'] === 'string'
    ) {
      const question = await sources.questions?.getQuestion(
        scope,
        item.sessionId,
        payload['questionId']
      );
      if (question?.answeredByType && question.answeredById)
        return {
          ...item,
          payload: {
            ...payload,
            answeredBy: { type: question.answeredByType, id: question.answeredById }
          }
        };
    }
    let run: MessageRun | null = null;
    if (typeof payload['runId'] === 'string') {
      const candidate = await getRun(payload['runId']);
      if (
        candidate &&
        candidate.tenantId === scope.tenantId &&
        (candidate.input.sessionContext?.sessionId === item.sessionId ||
          (await belongs(candidate.id, item.sessionId)))
      ) {
        run = candidate;
        payload = { ...payload, agentProfile: run.agentProfile ?? null };
        if (item.kind === 'agent_message' && run.binding?.principal?.source === 'automation')
          payload.automationReply = true;
        if (
          item.kind === 'call' &&
          payload.kind === 'tool' &&
          !payload.externalActivity &&
          typeof payload.callId === 'string' &&
          item.itemId === `native-call:${run.id}:${payload.callId}`
        ) {
          const old = oldDeclarationDetail(payload.detail);
          if (old) {
            const call = (await getCalls(run, item.sessionId)).find(
              (candidate) => candidate.callId === payload.callId
            );
            const declaration = reviewedApplicationDeclaration(call);
            if (declaration?.id === old.id)
              payload.detail = JSON.stringify({
                ...old.detail,
                applicationDeclaration: declaration,
                permissionReview: 'passed'
              });
          }
        }
        if (
          run.runRole === 'child' &&
          item.kind === 'call' &&
          item.parentItemId &&
          typeof payload.callId === 'string'
        ) {
          const id = payload.callId;
          const native =
            item.itemId === `native-call:${run.id}:${id}` &&
            (payload.kind === 'model' || payload.tool === 'agent.finish')
              ? (await getCalls(run, item.sessionId)).find((call) => call.callId === id)
              : undefined;
          const legacy =
            item.itemId === 'call:' + id && payload.kind === 'model'
              ? (await getLegacyCalls(run.id)).find((call) => call.id === id)
              : undefined;
          const message = native
            ? readSessionAssistantMessage(native)
            : legacy
              ? readLegacySessionModelMessage(legacy)
              : null;
          if (message?.text) payload.memberMessage = message.text;
        }
        // Older terminal runs can retain an unexecuted approval intent. It
        // cannot be approved or dispatched; repair the read projection without
        // rewriting the historical approval decision or executing its effect.
        if (
          item.kind === 'call' &&
          ['succeeded', 'failed', 'canceled'].includes(run.status) &&
          payload['status'] === 'intended'
        ) {
          payload = { ...payload, status: 'canceled' };
        }
        item = { ...item, payload };
      }
    }
    if (item.kind === 'agent_message' && typeof payload['runId'] === 'string') {
      if (!run) return item;
      // These presentations have their own durable owner, not a model-call receipt.
      if (ownDelivery(payload['lastEventType'])) return item;
      const profile = run.agentProfile;
      const contribution =
        !payload['externalActivity'] &&
        run.sessionId === item.sessionId &&
        (run.runRole === 'root' || run.runRole === 'continuation') &&
        profile?.agentId &&
        profile.revisionId &&
        profile.name
          ? {
              runId: run.id,
              agentId: profile.agentId,
              revisionId: profile.revisionId,
              name: profile.name
            }
          : undefined;
      if (typeof payload['callId'] === 'string') {
        const callId = payload['callId'];
        const exactItem = item.itemId === sessionModelMessageItemId(run.id, callId);
        const calls = exactItem ? await getCalls(run, item.sessionId) : [];
        const call = calls.find((candidate) => candidate.callId === callId);
        // Modern receipts are authoritative; legacy rows are a fallback, not
        // another query for every message of the same run.
        const legacyCalls = !call && exactItem ? await getLegacyCalls(run.id) : [];
        const legacy = legacyCalls.find((candidate) => candidate.id === callId);
        const message = call
          ? readSessionAssistantMessage(call)
          : legacy
            ? readLegacySessionModelMessage(legacy)
            : null;
        const current = call ?? legacy;
        const generation = current && textGeneration(current, run.id);
        const from = generation?.continuedFromCallId;
        let text = message?.text ?? '';
        let reasoningSummary = message?.reasoningSummary;
        let continuedFromItemId: string | undefined;
        if (
          typeof from === 'string' &&
          from &&
          from !== callId &&
          message?.status === 'succeeded' &&
          text.trim() &&
          (call ? generation?.finish?.kind === 'stop' : !generation?.termination)
        ) {
          // A page can start at the continuation. Follow only its host-recorded link
          // inside the authorized run, never a message id supplied by the client.
          let link: unknown = from;
          let successor: typeof call | typeof legacy = current;
          for (let depth = 0; depth < MAX_OUTPUT_RECOVERIES; depth++) {
            if (typeof link !== 'string' || !link) break;
            const target: string = link;
            let previous: ReturnType<typeof readSessionAssistantMessage> = null;
            if (call) {
              const prior: typeof call | undefined = calls.some((entry) => entry.callId === target)
                ? calls[calls.indexOf(successor as typeof call) - 1]
                : (await sources.ledger.loadProgressCorrelations?.(run.id, [target]))?.find(
                    (entry) => entry.callId === target
                  );
              if (
                prior?.callId === target &&
                prior.receipt?.outcome === 'succeeded' &&
                textGeneration(prior, run.id)?.finish?.kind === 'max-tokens'
              ) {
                previous = readSessionAssistantMessage(prior);
                link = textGeneration(prior, run.id)?.continuedFromCallId;
                successor = prior;
              }
            } else if (legacy) {
              const prior = legacyCalls[legacyCalls.indexOf(legacy) - 1];
              if (
                prior?.id === target &&
                prior.status === 'failed' &&
                prior.error?.code === 'provider_truncated' &&
                textGeneration(prior, run.id)?.termination === 'max-tokens'
              )
                previous = readLegacySessionModelMessage(prior);
              link = undefined;
            }
            if (!previous?.text.trim()) break;
            const prefix = previous.text;
            continuedFromItemId ??= sessionModelMessageItemId(run.id, target);
            if (prefix.length < 16 || !text.startsWith(prefix)) text = prefix + text;
            const summary = previous.reasoningSummary?.trim();
            if (summary && !reasoningSummary?.trimStart().startsWith(summary))
              reasoningSummary = reasoningSummary?.trim()
                ? summary + '\n\n' + reasoningSummary
                : summary;
          }
        }
        delete payload.reasoningSummary;
        return {
          ...item,
          ...(contribution && message?.status === 'succeeded' && message.text
            ? { contribution }
            : {}),
          payload: {
            ...payload,
            text,
            ...(continuedFromItemId ? { continuedFromItemId } : {}),
            reasoning: '',
            ...(reasoningSummary ? { reasoningSummary } : {}),
            status: message?.status ?? 'unknown',
            failure: message?.failure ?? null
          }
        };
      }
      if (payload['historical'] === true) return item;
      if (
        item.itemId === 'run:' + run.id &&
        payload.lastEventType === 'run.settled' &&
        payload.status === 'succeeded' &&
        !payload.resultItemId &&
        run.status === 'succeeded' &&
        run.output &&
        !run.binding?.graph
      ) {
        const resultItemId = legacyResultItemId(
          run.id,
          run.output,
          (await getLegacyCalls(run.id)).at(-1)
        );
        if (resultItemId) {
          // Feedback and permalinks on old replies belong to the settlement item.
          payload = {
            ...payload,
            resultItemId,
            conversation: {
              ...projectSessionProcess({ ...item, payload: { ...payload, text: run.output } }),
              resultItemId
            }
          };
        }
      }
      let text = run.output;
      // Graph End values use JSON serialization in the ledger. Decode only a
      // proven graph's string value for display; leave structured values and
      // deliberately quoted ordinary model output intact.
      if (run.binding?.graph && typeof text === 'string') {
        try {
          const value: unknown = JSON.parse(text);
          if (typeof value === 'string') text = value;
        } catch {
          /* Preserve legacy/non-JSON graph output verbatim. */
        }
      }
      return {
        ...item,
        ...(contribution && item.itemId === 'run:' + run.id && run.status === 'succeeded' && text
          ? { contribution }
          : {}),
        payload: { ...payload, text, status: run.status, failure: run.failure }
      };
    }
    if (item.kind === 'user_message' && item.itemId.startsWith('input:')) {
      const input = await sources.admission.getInput(scope, item.sessionId, item.itemId.slice(6));
      if (!input) return item;
      const sameInput =
        input.tenantId === scope.tenantId &&
        input.sessionId === item.sessionId &&
        item.itemId === 'input:' + input.id;
      const humanInput = sameInput && input.actorType === 'human';
      const senderDevice =
        humanInput && !payload.senderDevice
          ? await sources.senderDevice?.(
              { tenantId: scope.tenantId, userId: input.actorId },
              input.authorityCeiling
            )
          : undefined;
      const content = input.content as { text?: string; scheduledTask?: unknown } | string | null;
      const text = typeof content === 'string' ? content : (content?.text ?? '');
      const ceiling = input.authorityCeiling as { onBehalfOf?: { source?: string } } | null;
      let scheduledTask: object | undefined;
      if (
        sameInput &&
        !payload.origin &&
        input.actorType === 'service' &&
        input.actorId === 'execution-entry' &&
        ceiling?.onBehalfOf?.source === 'automation'
      ) {
        const card = typeof content === 'object' && content?.scheduledTask;
        if (card && typeof card === 'object') scheduledTask = card;
        else {
          const name = /^定时任务「([^\r\n]+?)」已触发(?:[。\r\n]|$)/u.exec(text)?.[1];
          if (name) scheduledTask = { name };
        }
      }
      const claim = input.claim as { claimedByRun?: unknown; requestRef?: unknown } | null;
      return {
        ...item,
        ...(humanInput &&
        (input.kind === 'advance' || input.kind === 'queue') &&
        typeof claim?.claimedByRun === 'string' &&
        claim.claimedByRun &&
        claim.requestRef === 'session-input:' + input.id
          ? { requestedExecution: { runId: claim.claimedByRun, actorId: input.actorId } }
          : {}),
        payload: {
          ...payload,
          ...(senderDevice ? { senderDevice } : {}),
          ...(input.actorType === 'service' && input.actorId === 'goal-continuation'
            ? { origin: 'goal-continuation' }
            : {}),
          ...(input.actorType === 'service' && input.actorId === 'task-handoff'
            ? { origin: 'task-handoff' }
            : {}),
          ...(scheduledTask ? { origin: 'scheduled-task', scheduledTask } : {}),
          text,
          attachmentVersionIds: input.attachmentVersionIds,
          status: input.status
        }
      };
    }
    if (item.kind === 'surface' && typeof payload['surfaceId'] === 'string') {
      const surface = await getSurface(payload['surfaceId']);
      if (surface?.sessionId === item.sessionId)
        return { ...item, payload: { ...payload, surface } };
    }
    return item;
  };

  // A 200-item page must not enqueue hundreds of database operations at once.
  // Two workers leave room in the shared pool for auth, streams and dispatch.
  const result = new Array<SessionItemView>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(2, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        result[index] = withSessionProcess(await hydrate(items[index]!));
      }
    })
  );
  return result;
}
