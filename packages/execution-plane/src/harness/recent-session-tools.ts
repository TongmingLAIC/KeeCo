import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import {
  isBindingIntact,
  requireDefaultAgentRuntimeDeepEqual,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunStore,
  type WorkingRunIdentity
} from '@keeco/agent-runtime/portable';

type RecentToolStore = Pick<
  RunStore,
  'listRecentSessionRunIds' | 'getWorkingIdentity' | 'revalidateSessionRun' | 'listNativeUsedTools'
>;

const equal = (a: unknown, b: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(a, b);

function samePrincipal(original: ExecutionPrincipal, current: ExecutionPrincipal) {
  if (equal(original, current)) return true;
  const { localOwnerAuthentication: first, ...previous } = original;
  const { localOwnerAuthentication: second, ...next } = current;
  return sameLocalOwnerExecutionAuthority(first, second) && equal(previous, next);
}

/** Hints only. Current discovery, binding and visibility checks still govern each name. */
export async function recentSessionTools(
  store: RecentToolStore,
  binding: ExecutionBinding,
  sessionId: string,
  historyFromInputSeq: number,
  signal?: AbortSignal
): Promise<string[]> {
  signal?.throwIfAborted();
  try {
    if (
      !store.listRecentSessionRunIds ||
      !store.getWorkingIdentity ||
      !store.revalidateSessionRun ||
      !store.listNativeUsedTools ||
      !sessionId.trim() ||
      !Number.isSafeInteger(historyFromInputSeq) ||
      historyFromInputSeq < 0 ||
      binding.principal.subject.kind !== 'user' ||
      !isBindingIntact(binding)
    )
      return [];
    const digest = binding.closureDigest;
    const principal = structuredClone(binding.principal);
    const { tenantId, workspaceId } = principal;
    const ids = await store.listRecentSessionRunIds({
      tenantId,
      workspaceId,
      sessionId,
      userId: principal.subject.id,
      historyFromInputSeq
    });
    signal?.throwIfAborted();
    if (!Array.isArray(ids)) return [];
    const sources: { run: WorkingRunIdentity; names: string[] }[] = [];
    for (const id of new Set(ids.slice(0, 3))) {
      if (typeof id !== 'string' || !id) continue;
      const run = await store.getWorkingIdentity(id);
      signal?.throwIfAborted();
      const session = run?.input.sessionContext;
      if (
        !run ||
        run.id !== id ||
        run.tenantId !== tenantId ||
        run.workspaceId !== workspaceId ||
        run.status !== 'succeeded' ||
        run.executionKind !== 'harness' ||
        !run.input.principal ||
        !equal(run.input.principal, run.binding?.principal) ||
        !samePrincipal(run.input.principal, principal) ||
        session?.sessionId !== sessionId ||
        session.parentRunId != null ||
        !Number.isSafeInteger(session.sourceInputSeq) ||
        session.sourceInputSeq < historyFromInputSeq
      )
        continue;
      const snapshot = structuredClone(run);
      const authorized = await store.revalidateSessionRun(id, sessionId);
      signal?.throwIfAborted();
      if (authorized.ok !== true) continue;
      const names = await store.listNativeUsedTools(id);
      signal?.throwIfAborted();
      if (!Array.isArray(names)) return [];
      if (names.length) sources.push({ run: snapshot, names: [...names] });
    }
    // A subsequent ledger read can outlive the first source's membership.
    const result = new Set<string>();
    for (const { run, names } of sources) {
      const current = await store.getWorkingIdentity(run.id);
      signal?.throwIfAborted();
      if (!equal(current, run)) continue;
      const authorized = await store.revalidateSessionRun(run.id, sessionId);
      signal?.throwIfAborted();
      if (authorized.ok !== true) continue;
      for (const name of names)
        if (typeof name === 'string' && name.trim() && name.length <= 256) result.add(name);
    }
    return binding.closureDigest === digest && isBindingIntact(binding) ? [...result] : [];
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}
