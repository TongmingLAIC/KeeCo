import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import { isDriverState, type DriverState, type DriverTranscriptEntry } from '../domain/driver.js';
import { isTerminalRun, type RunRecord } from '../domain/state.js';
import type { RunScope, RunStore } from '../store/port.js';
import type { ExecutionPrincipal } from './binding.js';

/**
 * E01 H1 — trusted multi-turn run history.
 *
 * RunStore is the ONLY history authority: a prior run's transcript lives in
 * its own ledger row and is never copied into a writable protocol transcript.
 * A submission may carry ordered REFERENCES to prior runs through the
 * server-private SubmissionContext (never the public wire); this module is
 * the single reader that validates those references against the ledger and
 * projects role-preserving `DriverTranscriptEntry` views for model context,
 * load and replay. Every read revalidates — a protocol display cache is never
 * an execution basis.
 */

/**
 * Bumped when the reference/digest/validation semantics below change.
 *
 * v2: the projected transcript — and therefore the
 * reference digest — now includes the run's FINAL no-tool-round assistant
 * reply (driverState.finalOutput). A v1 reference never validated a final
 * output it could not see; no v1 accepted history was ever persisted (the
 * production reader wiring lands in the same round), and v1 references are
 * refused by exact policy match rather than silently re-interpreted.
 */
export const RUN_HISTORY_POLICY_VERSION = 2;

/**
 * One prior run, pinned at the exact state the submitter saw. The digest
 * covers the run's own transcript at that version: any later drift (a rewind,
 * a recovered write) refuses the reference instead of silently serving
 * different history under the same pin.
 */
export interface RunHistoryReference {
  readonly runId: string;
  readonly leaseGeneration: number;
  readonly driverVersion: number;
  /** sha256:<64hex> — canonical digest of the referenced driver transcript state. */
  readonly transcriptDigest: string;
}

/** The server-validated history sealed into a run at accept time. */
export interface AcceptedRunHistory {
  /** Ordered prior-run references (oldest conversation first). */
  readonly references: readonly RunHistoryReference[];
  /** Canonical digest over the ordered references — part of the idempotency digest. */
  readonly digest: string;
  readonly policyVersion: number;
}

export type RunHistoryRefusalReason =
  /** No history reader is wired where one is required. */
  | 'history_unavailable'
  /** Malformed reference / accepted-history shape. */
  | 'history_invalid'
  /** The referenced run does not exist (or is the run being submitted). */
  | 'history_run_missing'
  /** The referenced run lives in another tenant/workspace. */
  | 'history_scope_mismatch'
  /** The current principal cannot prove ownership of the referenced run. */
  | 'history_owner_mismatch'
  /** The referenced run has not settled (only terminal runs are history). */
  | 'history_not_settled'
  /** The run's lease generation moved since the reference was minted. */
  | 'history_generation_drift'
  /** The run's driver version moved since the reference was minted. */
  | 'history_version_drift'
  /** The run's transcript no longer matches the referenced digest. */
  | 'history_digest_drift';

export type RunHistoryRead<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: RunHistoryRefusalReason; readonly message: string };

/**
 * The canonical PROJECTED transcript of one run: its own ledger transcript
 * plus, when the run finished with a no-tool-round final reply, that reply as
 * a derived assistant entry. The ledger row is never rewritten — the final
 * output lives in `driverState.finalOutput`, and every history consumer
 * (digest, loadTranscript, replay projection) sees it through THIS function
 * so the digest can only ever cover exactly what the projections show.
 */
export function projectRunTranscript(state: DriverState): DriverTranscriptEntry[] {
  const entries = [...state.transcript];
  if (state.phase === 'done' && typeof state.finalOutput === 'string' && state.finalOutput !== '') {
    const last = entries[entries.length - 1];
    // applyModelResponse never writes the final reply into the transcript, so
    // the guard below only defends against a hand-seeded duplicate (a test
    // fixture or a future writer change) — projection never doubles it.
    if (!last || last.role !== 'assistant' || last.content !== state.finalOutput)
      entries.push({ role: 'assistant', content: state.finalOutput });
  }
  return entries;
}

/**
 * Canonical transcript digest of a run's driver state — over the CANONICAL
 * PROJECTION (round-9: including the final no-tool-round reply), so a
 * tampered finalOutput drifts the digest exactly like a tampered transcript.
 */
export function driverTranscriptDigest(state: DriverState): string {
  return `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(
    JSON.stringify({
      version: state.version ?? 1,
      iteration: state.iteration,
      transcript: projectRunTranscript(state)
    })
  )}`;
}

/** Canonical digest over ordered references (the accepted-history identity). */
export function referencesDigest(references: readonly RunHistoryReference[]): string {
  return `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(
    JSON.stringify(
      references.map((reference) => [
        reference.runId,
        reference.leaseGeneration,
        reference.driverVersion,
        reference.transcriptDigest
      ])
    )
  )}`;
}

/** Builds the reference for a run's CURRENT state; null when it carries no valid driver state. */
export function referenceOfRun(run: RunRecord): RunHistoryReference | null {
  if (!isDriverState(run.driverState)) return null;
  return {
    runId: run.id,
    leaseGeneration: run.leaseGeneration,
    driverVersion: run.driverVersion,
    transcriptDigest: driverTranscriptDigest(run.driverState)
  };
}

const isReferenceShape = (value: unknown): value is RunHistoryReference => {
  if (typeof value !== 'object' || value === null) return false;
  const reference = value as Record<string, unknown>;
  return (
    typeof reference['runId'] === 'string' &&
    reference['runId'].length > 0 &&
    typeof reference['leaseGeneration'] === 'number' &&
    Number.isInteger(reference['leaseGeneration']) &&
    reference['leaseGeneration'] >= 1 &&
    typeof reference['driverVersion'] === 'number' &&
    Number.isInteger(reference['driverVersion']) &&
    reference['driverVersion'] >= 0 &&
    typeof reference['transcriptDigest'] === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(reference['transcriptDigest'])
  );
};

const sameSubject = (
  a: Pick<ExecutionPrincipal, 'subject'> | null,
  b: Pick<ExecutionPrincipal, 'subject'> | null
): boolean => {
  if (!a || !b) return false;
  return a.subject.kind === b.subject.kind && a.subject.id === b.subject.id;
};

/** History validation context: the CURRENT trusted principal and target scope. */
export interface RunHistoryContext {
  readonly principal: ExecutionPrincipal | null;
  readonly scope: RunScope;
}

/**
 * The authoritative history reader. All history-consuming paths (model
 * context assembly, load/replay projection, crash-window recovery) go through
 * this ONE port so validation can never diverge between them.
 */
export interface RunHistoryReader {
  /**
   * Validates ordered references against the ledger and seals them into an
   * AcceptedRunHistory. Item-by-item: scope, owner, terminal status, source
   * generation, driver version, transcript digest. Duplicates are refused —
   * a conversation references each prior run exactly once.
   */
  validate(
    input: RunHistoryContext & { references: readonly unknown[] }
  ): Promise<RunHistoryRead<AcceptedRunHistory>>;

  /**
   * Loads the role-preserving transcript projection for an ACCEPTED history,
   * revalidating every reference against the CURRENT ledger state (a run
   * drift, rewind or re-generation between accept and use refuses the load —
   * history anomalies never degrade into an empty-history success).
   */
  loadTranscript(
    input: RunHistoryContext & { history: AcceptedRunHistory }
  ): Promise<RunHistoryRead<readonly DriverTranscriptEntry[]>>;

  /**
   * Projects ONE run's transcript under the current authorization (the
   * load/replay read path). Same validations as reference validation — the
   * caller supplies the run's current reference facts.
   */
  readRunProjection(
    input: RunHistoryContext & { reference: RunHistoryReference }
  ): Promise<RunHistoryRead<{ run: RunRecord; entries: readonly DriverTranscriptEntry[] }>>;
}

/** The production reader over a RunStore. Pure ledger reads — no caches. */
export function createRunHistoryReader(store: RunStore): RunHistoryReader {
  const validateRun = async (
    context: RunHistoryContext,
    reference: RunHistoryReference
  ): Promise<RunHistoryRead<RunRecord>> => {
    const run = await store.getRun(reference.runId);
    if (!run)
      return {
        ok: false,
        reason: 'history_run_missing',
        message: `先前运行 ${reference.runId} 在账本中不存在。`
      };
    if (run.tenantId !== context.scope.tenantId || run.workspaceId !== context.scope.workspaceId)
      return {
        ok: false,
        reason: 'history_scope_mismatch',
        message: `先前运行 ${run.id} 属于其他 scope。`
      };
    // Owner: the run's persisted submitting principal must BE the current
    // principal (kind + id). A run whose row carries no persisted principal
    // proves nothing — fail closed rather than trusting the reference alone.
    const owner = run.input.principal ?? null;
    if (!sameSubject(owner, context.principal))
      return {
        ok: false,
        reason: 'history_owner_mismatch',
        message: `先前运行 ${run.id} 不是由当前主体提交的。`
      };
    if (!isTerminalRun(run.status))
      return {
        ok: false,
        reason: 'history_not_settled',
        message: `先前运行 ${run.id} has not settled（状态 ${run.status}）；未完成的工作不能作为历史。`
      };
    if (run.leaseGeneration !== reference.leaseGeneration)
      return {
        ok: false,
        reason: 'history_generation_drift',
        message: `先前运行 ${run.id} 已变更到租约代次 ${run.leaseGeneration}，但引用固定的是 ${reference.leaseGeneration}。`
      };
    if (run.driverVersion !== reference.driverVersion)
      return {
        ok: false,
        reason: 'history_version_drift',
        message: `先前运行 ${run.id} 已推进到驱动版本 ${run.driverVersion}，但引用固定的是 ${reference.driverVersion}。`
      };
    if (!isDriverState(run.driverState))
      return {
        ok: false,
        reason: 'history_digest_drift',
        message: `先前运行 ${run.id} 没有可计算摘要的有效驱动记录。`
      };
    const digest = driverTranscriptDigest(run.driverState);
    if (digest !== reference.transcriptDigest)
      return {
        ok: false,
        reason: 'history_digest_drift',
        message: `先前运行 ${run.id} 的记录已不再匹配所引用的摘要。`
      };
    return { ok: true, value: run };
  };

  return {
    async validate(input) {
      if (!Array.isArray(input.references))
        return {
          ok: false,
          reason: 'history_invalid',
          message: '历史引用必须是列表。'
        };
      const seen = new Set<string>();
      const references: RunHistoryReference[] = [];
      for (const candidate of input.references) {
        if (!isReferenceShape(candidate))
          return {
            ok: false,
            reason: 'history_invalid',
            message:
              '历史引用必须是 {runId, leaseGeneration, driverVersion, transcriptDigest} 固定项。'
          };
        if (seen.has(candidate.runId))
          return {
            ok: false,
            reason: 'history_invalid',
            message: `先前运行 ${candidate.runId} 被引用了多次。`
          };
        seen.add(candidate.runId);
        references.push(candidate);
      }
      for (const reference of references) {
        const validated = await validateRun(input, reference);
        if (!validated.ok) return validated;
      }
      return {
        ok: true,
        value: {
          references,
          digest: referencesDigest(references),
          policyVersion: RUN_HISTORY_POLICY_VERSION
        }
      };
    },

    async loadTranscript(input) {
      const { history } = input;
      if (
        typeof history.digest !== 'string' ||
        typeof history.policyVersion !== 'number' ||
        // Round-9: exact policy match. The v2 digest semantics differ from v1
        // (the projection now covers the final reply), so an older accepted
        // history is refused as not-sealed-by-this-authority instead of being
        // quietly re-validated under different coverage.
        history.policyVersion !== RUN_HISTORY_POLICY_VERSION ||
        !Array.isArray(history.references) ||
        history.digest !== referencesDigest(history.references)
      )
        return {
          ok: false,
          reason: 'history_invalid',
          message: '已接受的历史格式无效或未经历史授权服务封存。'
        };
      const runs: { run: RunRecord; state: DriverState }[] = [];
      for (const reference of history.references) {
        const validated = await validateRun(input, reference);
        if (!validated.ok) return validated;
        runs.push({ run: validated.value, state: validated.value.driverState as DriverState });
      }
      return { ok: true, value: projectCombinedTranscript(runs) };
    },

    async readRunProjection(input) {
      const validated = await validateRun(input, input.reference);
      if (!validated.ok) return validated;
      const state = validated.value.driverState as DriverState;
      return {
        ok: true,
        value: {
          run: validated.value,
          entries: projectCombinedTranscript([{ run: validated.value, state }])
        }
      };
    }
  };
}

/** Stable per-run tool-call id prefix for the derived (never ledger) view. */
const prefixedId = (runId: string, id: string): string => `${runId}::${id}`;

/**
 * Projects the runs' OWN transcripts into one combined view. Properties:
 * - roles, toolCalls and toolCallId survive verbatim (no User:/Assistant:
 *   string flattening);
 * - each run contributes its CANONICAL PROJECTION (round-9): the ledger
 *   transcript plus the final no-tool-round reply as a derived assistant
 *   entry, so the next round's model sees the prior round's ANSWER, not just
 *   its tool traffic;
 * - references are NOT expanded recursively — each run contributes exactly
 *   its own projection, so round N sees round N-1 once, never a re-flattened
 *   copy of round 1;
 * - a tool-call id colliding across runs is rewritten ONLY in this derived
 *   view with a stable runId prefix (both the assistant toolCalls[].id and
 *   the matching tool entries' toolCallId, so pairing survives); the source
 *   ledger rows are never touched.
 */
export function projectCombinedTranscript(
  runs: readonly { run: { id: string }; state: DriverState }[]
): DriverTranscriptEntry[] {
  // Pass 1: which tool-call ids collide across different runs?
  const owners = new Map<string, Set<string>>();
  const noteIds = (runId: string, ids: readonly string[]) => {
    for (const id of ids) {
      const set = owners.get(id) ?? new Set<string>();
      set.add(runId);
      owners.set(id, set);
    }
  };
  for (const { run, state } of runs) {
    for (const entry of projectRunTranscript(state)) {
      if (entry.role === 'assistant' && entry.toolCalls)
        noteIds(
          run.id,
          entry.toolCalls.map((call) => call.id)
        );
      else if (entry.role === 'tool' && entry.toolCallId) noteIds(run.id, [entry.toolCallId]);
    }
  }
  const collides = (id: string, runId: string): boolean => {
    const set = owners.get(id);
    return !!set && set.size > 1 && set.has(runId);
  };
  // Pass 2: clone; prefix only the colliding ids of the later run.
  const out: DriverTranscriptEntry[] = [];
  for (const { run, state } of runs) {
    for (const entry of projectRunTranscript(state)) {
      if (entry.role === 'assistant' && entry.toolCalls) {
        out.push({
          ...entry,
          toolCalls: entry.toolCalls.map((call) => ({
            ...call,
            ...(collides(call.id, run.id) ? { id: prefixedId(run.id, call.id) } : {})
          }))
        });
        continue;
      }
      if (entry.role === 'tool' && entry.toolCallId && collides(entry.toolCallId, run.id)) {
        out.push({ ...entry, toolCallId: prefixedId(run.id, entry.toolCallId) });
        continue;
      }
      out.push({ ...entry });
    }
  }
  return out;
}

/** Type guard for accepted history rows persisted on runs (pre-H1 rows: null/undefined). */
export function isAcceptedRunHistory(value: unknown): value is AcceptedRunHistory {
  if (typeof value !== 'object' || value === null) return false;
  const history = value as Record<string, unknown>;
  return (
    typeof history['digest'] === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(history['digest']) &&
    typeof history['policyVersion'] === 'number' &&
    Array.isArray(history['references']) &&
    history['references'].every(isReferenceShape)
  );
}
