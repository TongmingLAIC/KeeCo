/**
 * Management operation state machine, version switching, and recovery
 * (handoff C05).
 *
 * Every management action on one installation/publication scope runs
 * serialized: an in-process queue per scope plus a caller-supplied durable
 * ControlGate that owns cross-process CAS on control versions. Operations
 * persist their phase and acquired resources so a disconnected requester —
 * or a crashed process — can query or resume them. The coordinator never
 * lets an enable result overwrite a newer disable intent: every commit
 * re-checks the control version first (C05.4, fault window table).
 */

import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import {
  HarnessErrorCode,
  HarnessOperationError,
  HarnessPhase,
  type ManagementOutcome
} from './errors.js';

export type ManagementOperationKind =
  'enable' | 'disable' | 'configure' | 'upgrade' | 'uninstall' | 'recover';

/** Facts published atomically with the operation result, before local admission. */
export interface InstallationActivation {
  readonly packageChange?: {
    readonly fromPackageId: string;
    readonly toPackageId: string;
    readonly dependencyLock: readonly {
      readonly packageId: string;
      readonly sourceNamespace: string;
      readonly packageKey: string;
      readonly version: string;
      readonly digest: string;
      readonly installOrder: number;
    }[];
  };
  readonly desiredState?: 'enabled' | 'disabled';
  readonly revisionId?: string;
  readonly instance?: {
    readonly publicationId: string;
    readonly generationId: string;
    readonly role: string;
    readonly ownerId: string;
    readonly ownerFence: string;
    readonly scopeDescription: string;
  };
}

/** Durable coordination port implemented by the plugin platform. */
export interface ControlGate {
  /**
   * Reserve the operation with a CAS on the installation's control version.
   * Rejects with controlVersionConflict when another action already advanced
   * it. When the same idempotency key replays, the reservation is NOT
   * re-taken: the settled operation's original outcome returns as `replayed`
   * (the coordinator returns it without re-running the body), while an
   * unsettled operation from the same key reserves nothing new and continues
   * under its original control version (C05 idempotency; V62/V63).
   *
   * R05: the idempotency key binds the FULL intent through `intentDigest`.
   * A replay under the same key with a different digest — another kind,
   * another control version, another configuration asset — is REJECTED, never
   * answered with the original outcome for a different intent. An unsettled
   * operation owned by another fence is refused outright: a fresh process
   * continues it only after {@link ControlGate.adoptStale} reclaimed it.
   */
  begin(input: {
    readonly installationId: string;
    readonly operationId: string;
    readonly kind: ManagementOperationKind;
    readonly expectedControlVersion: number;
    readonly idempotencyKey: string;
    readonly intentDigest: string;
    readonly actorId?: string;
    readonly targetVersion?: string;
  }): Promise<{ readonly controlVersion: number; readonly replayed?: ManagementOutcome }>;

  /**
   * Persist phase progress and newly acquired resources. R05: this is
   * also the durable liveness heartbeat — every phase transition refreshes
   * `lastProgressAt`, which is the ONLY evidence recovery may use to claim a
   * foreign-owner operation. Only the owning fence may advance a live
   * operation; a stale holder cannot touch one that was adopted away.
   */
  progress(
    operationId: string,
    phase: HarnessPhase,
    resources?: readonly ResourceAcquisitionRecord[]
  ): Promise<void>;

  /**
   * Commit the settled outcome durably. R05: applied/restart-required
   * outcomes settle only when this gate's fence owns the row AND the
   * installation's live control version still equals the operation's start
   * version (or the row was adopted by recovery, whose version window is
   * explicitly spent). Failure outcomes settle under ownership alone — a
   * failed intent must never stay unsettled forever because its version
   * moved.
   */
  commit(
    operationId: string,
    outcome: ManagementOutcome,
    activation?: InstallationActivation
  ): Promise<void>;

  /** Operations that never settled — the recovery input. */
  listUnsettled(): Promise<readonly PersistedOperationRecord[]>;

  /**
   * Claim an unsettled foreign-owner operation once its liveness is stale past
   * `claimAfterMs`: flips the owner fence to this gate's and marks the
   * row adopted. A live owner's in-flight operation is never claimable — its
   * heartbeats keep `lastProgressAt` fresh. `claimAfterMs` must be positive:
   * stale liveness is the ONLY claim evidence, so a zero window (any
   * heartbeat counts as dead, including one refreshed milliseconds ago by the
   * fence that just adopted the row) is a steal and refuses. Returns false
   * when the row settled, is already ours, the window is non-positive, or
   * another claimant won the race.
   */
  adoptStale(operationId: string, options: { readonly claimAfterMs: number }): Promise<boolean>;

  /**
   * Durable re-read of the installation's control version:
   * the coordinator calls this before committing an applied outcome so a
   * stale in-process reservation can never publish success over a moved
   * installation.
   */
  assertCurrent(installationId: string, expectedControlVersion: number): Promise<void>;
}

/** A durable record of one acquired resource. */
export interface ResourceAcquisitionRecord {
  /** Stable identity of the acquired resource (owner, directory, connection). */
  readonly key: string;
  /** How to release it again; absent when the owner record alone suffices. */
  readonly releaseHint?: string;
}

/** One persisted, unsettled management operation. */
export interface PersistedOperationRecord {
  readonly operationId: string;
  readonly installationId: string;
  readonly kind: ManagementOperationKind;
  readonly targetVersion?: string;
  readonly startControlVersion: number;
  readonly phase: HarnessPhase;
  readonly resources: readonly ResourceAcquisitionRecord[];
  readonly startedAt: string;
  /** Fence of the process that owned this operation when it stopped settling. */
  readonly ownerFence: string;
  /** Last durable phase heartbeat — the recovery liveness evidence. */
  readonly lastProgressAt: string;
  /** Whether recovery claimed this row past a stale heartbeat. */
  readonly adopted: boolean;
}

/** Host-side resource with its in-process disposer. */
export interface ResourceAcquisition {
  readonly key: string;
  readonly release: () => Promise<void>;
}

/** Runtime state of one plugin instance inside the host. */
export type InstanceRuntimeState =
  | 'preparing'
  | 'ready'
  | 'active'
  | 'draining'
  | 'releasing'
  | 'released'
  | 'preparation-failed'
  | 'release-failed';

const transitions: Readonly<Record<InstanceRuntimeState, readonly InstanceRuntimeState[]>> = {
  preparing: ['ready', 'preparation-failed', 'releasing'],
  ready: ['active', 'releasing', 'preparation-failed'],
  active: ['draining', 'releasing'],
  draining: ['releasing', 'active'],
  releasing: ['released', 'release-failed'],
  released: [],
  'preparation-failed': ['preparing', 'releasing'],
  'release-failed': ['releasing', 'released']
};

/** Assert a runtime-state transition is legal; keeps observers honest. */
export function assertRuntimeTransition(
  from: InstanceRuntimeState,
  to: InstanceRuntimeState
): void {
  if (from === to) return;
  if (!transitions[from].includes(to))
    throw new HarnessOperationError({
      code: HarnessErrorCode.controlVersionConflict,
      phase: 'commit',
      reason: `实例状态转换非法：${from} → ${to}。`,
      retryable: false
    });
}

/** One in-flight management operation handed to the business executor. */
export interface OperationContext {
  readonly operationId: string;
  readonly installationId: string;
  readonly kind: ManagementOperationKind;
  readonly controlVersion: number;
  /** Announce a phase transition durably. */
  enter(phase: HarnessPhase): Promise<void>;
  /** Register an acquired resource for reverse-order release on failure. */
  acquire(key: string, release: () => Promise<void>): void;
  /** Re-check the control version before committing. */
  assertCurrent(expectedControlVersion: number): void;
  /** Commit durable admission facts; only after success may the host switch. */
  commit(outcome: ManagementOutcome, activation: InstallationActivation): Promise<void>;
  /**
   * Queue follow-up work as a NEW operation instead of recursing into the
   * same exclusive transaction.
   */
  defer(kind: ManagementOperationKind, reason: string): void;
  /** Deferred follow-ups recorded for the caller to submit after commit. */
  readonly deferred: readonly { kind: ManagementOperationKind; reason: string }[];
}

/** Request shape every management surface shares. */
export interface ManagementRequest {
  /** Verified requester when issued by an interactive management surface. */
  readonly actorId?: string;
  readonly installationId: string;
  readonly kind: ManagementOperationKind;
  readonly expectedControlVersion: number;
  readonly idempotencyKey: string;
  readonly targetVersion?: string;
  /**
   * Digest of the configuration asset this intent seals. Part of the
   * intent digest: the same idempotency key replayed with a different asset
   * is a DIFFERENT intent and is rejected, not replayed.
   */
  readonly configurationAssetHash?: string;
  /** Optional explicit operation id; generated when omitted. */
  readonly operationId?: string;
}

/**
 * The full intent bound to one idempotency key: kind, target
 * installation, expected control version, target version and sealed
 * configuration asset together. Content-addressed so a replay of the key with
 * different content is detectable by the gate, while an identical retry
 * replays the original outcome.
 */
export function managementIntentDigest(request: ManagementRequest): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        kind: request.kind,
        installationId: request.installationId,
        ...(request.actorId ? { actorId: request.actorId } : {}),
        expectedControlVersion: request.expectedControlVersion,
        targetVersion: request.targetVersion ?? null,
        configurationAssetHash: request.configurationAssetHash ?? null
      })
    )
    .digest('hex');
}

export interface LifecycleCoordinatorOptions {
  /** Re-validate that the control version is still current, reading durable state. */
  readonly assertCurrent?: (installationId: string, controlVersion: number) => Promise<void>;
}

/**
 * Serialized management executor.
 *
 * The same instance serves API and Worker processes of one deployment; the
 * durable gate — not this queue — is what makes cross-process behavior
 * correct. The queue exists to keep one process from racing itself.
 */
export class LifecycleCoordinator {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly gate: ControlGate,
    private readonly options: LifecycleCoordinatorOptions = {}
  ) {}

  /**
   * Run one management operation. The executor body receives an
   * {@link OperationContext}; whatever it acquires through `acquire()` is
   * released in reverse order when it throws, and each release
   * failure is retained in the failed outcome — a timeout is never a
   * release.
   */
  async run(
    request: ManagementRequest,
    body: (context: OperationContext) => Promise<ManagementOutcome>
  ): Promise<ManagementOutcome> {
    const operationId = request.operationId ?? newEntityId();
    const previous = this.queues.get(request.installationId) ?? Promise.resolve();
    const turn = previous.then(
      () => this.execute(operationId, request, body),
      () => this.execute(operationId, request, body)
    );
    this.queues.set(
      request.installationId,
      turn.then(
        () => {},
        () => {}
      )
    );
    return turn;
  }

  private async execute(
    operationId: string,
    request: ManagementRequest,
    body: (context: OperationContext) => Promise<ManagementOutcome>
  ): Promise<ManagementOutcome> {
    const reserved = await this.gate.begin({
      installationId: request.installationId,
      operationId,
      kind: request.kind,
      expectedControlVersion: request.expectedControlVersion,
      idempotencyKey: request.idempotencyKey,
      intentDigest: managementIntentDigest(request),
      ...(request.actorId ? { actorId: request.actorId } : {}),
      ...(request.targetVersion ? { targetVersion: request.targetVersion } : {})
    });
    // A settled operation replaying under the same idempotency key returns
    // its original outcome — the body never runs twice for one logical
    // operation.
    if (reserved.replayed) return reserved.replayed;
    const { controlVersion } = reserved;
    const acquired: ResourceAcquisition[] = [];
    const deferred: { kind: ManagementOperationKind; reason: string }[] = [];
    let phase: HarnessPhase = 'resolve';
    let committed: ManagementOutcome | undefined;
    const context: OperationContext = {
      operationId,
      installationId: request.installationId,
      kind: request.kind,
      controlVersion,
      enter: async (next) => {
        phase = next;
        await this.gate.progress(operationId, next, acquired.map(toRecord));
      },
      acquire: (key, release) => {
        acquired.push({ key, release });
      },
      assertCurrent: (expected) => {
        if (expected !== controlVersion)
          throw new HarnessOperationError({
            code: HarnessErrorCode.controlVersionConflict,
            phase,
            operationId,
            installationId: request.installationId,
            reason: `控制版本已从 ${expected} 变更为 ${controlVersion}；拒绝提交过期操作。`,
            retryable: false
          });
      },
      commit: async (outcome, activation) => {
        if (committed) throw new Error('操作准入已提交。');
        await this.gate.commit(operationId, outcome, activation);
        committed = outcome;
      },
      defer: (kind, reason) => {
        deferred.push({ kind, reason });
      },
      deferred
    };
    try {
      await context.enter('acquire');
      const outcome = await body(context);
      if (committed) return committed;
      if (outcome.kind === 'failed') throw new HarnessOperationError(outcome.fact);
      // R05: an outcome that claims the desired state took effect is committed
      // only after a durable re-read confirms the control version never
      // moved — the in-process reservation alone is not evidence.
      if (outcome.kind === 'applied' || outcome.kind === 'restart-required')
        await this.options.assertCurrent?.(request.installationId, controlVersion);
      await this.gate.commit(operationId, outcome);
      return outcome;
    } catch (error) {
      // A durable admission is irrevocable within this operation. A local
      // switch/retirement error is recovered from the committed head; never
      // destroy the committed candidate or overwrite its result with failure.
      if (committed) throw error;
      // Reverse-order release of everything this operation acquired, each
      // release error retained. Release failures never overwrite the
      // original cause; they surface as cleanup facts on the failed outcome.
      const cleanupErrors: string[] = [];
      for (const resource of [...acquired].reverse()) {
        try {
          await resource.release();
        } catch (releaseError) {
          cleanupErrors.push(`${resource.key}: ${String(releaseError)}`);
        }
      }
      const fact =
        error instanceof HarnessOperationError
          ? error.fact
          : {
              code: HarnessErrorCode.recoveryManual,
              phase,
              operationId,
              installationId: request.installationId,
              reason: String(error),
              retryable: false
            };
      const outcome: ManagementOutcome = {
        kind: 'failed',
        operationId,
        fact: cleanupErrors.length
          ? {
              ...fact,
              cleanupConfirmed: false,
              cleanupErrors: [...(fact.cleanupErrors ?? []), ...cleanupErrors]
            }
          : { ...fact, cleanupConfirmed: true }
      };
      await this.gate.commit(operationId, outcome).catch((settleError: unknown) => {
        // The failure outcome could not settle (the row was adopted or
        // settled elsewhere); surface BOTH facts — the original cause stays
        // primary, the settlement refusal chained.
        if (error instanceof HarnessOperationError) {
          throw new HarnessOperationError(error.fact, settleError);
        }
        throw new HarnessOperationError(fact, settleError);
      });
      if (error instanceof HarnessOperationError) throw error;
      throw new HarnessOperationError(fact, error);
    }
  }

  /**
   * Restart recovery (§10.6, C05 recovery). Stale operations are re-entered
   * idempotently under a NEW fence; resources recorded in the operation are
   * released by their owners before anything re-acquires them. Returns the
   * plan the platform layer executes with its own owners.
   *
   * R05: a foreign-owner operation is no longer assumed dead. Its last
   * durable heartbeat decides: fresh liveness (`lastProgressAt` within
   * `claimAfterMs`) means another process is actively working it — the plan
   * says leave it alone; stale liveness is the only evidence that lets the
   * platform layer claim it through {@link ControlGate.adoptStale}.
   */
  async reconcile(fences: {
    readonly current: string;
    readonly claimAfterMs: number;
    readonly adopt: (operation: PersistedOperationRecord) => void;
  }): Promise<readonly ReconciliationAction[]> {
    const unsettled = await this.gate.listUnsettled();
    const actions: ReconciliationAction[] = [];
    for (const operation of unsettled) {
      if (operation.ownerFence === fences.current) {
        actions.push({ operationId: operation.operationId, action: 'resume', operation });
        fences.adopt(operation);
        continue;
      }
      const ageMs = Date.now() - Date.parse(operation.lastProgressAt);
      // LIVE means "at or inside the claim window" — a heartbeat dated in
      // the FUTURE by clock skew between the database and this process is
      // fresher than fresh, never claimable, and an unparseable heartbeat
      // is unknown liveness: claiming demands POSITIVE staleness evidence
      // (R05), so both stay with the live owner (fail-safe).
      if (!Number.isFinite(ageMs) || ageMs < fences.claimAfterMs) {
        // A live heartbeat under a foreign fence: someone else's in-flight
        // operation. Claiming it would be stealing work that is progressing.
        actions.push({
          operationId: operation.operationId,
          action: 'live-elsewhere',
          operation
        });
        continue;
      }
      // An operation owned by a fence that no longer reports liveness is not
      // trusted to have finished releasing; the plan says re-run its cleanup
      // idempotently under the new fence before resuming the intent — after
      // the adoption CAS confirms the heartbeat stayed stale.
      actions.push({
        operationId: operation.operationId,
        action: 'release-then-resume',
        operation
      });
    }
    return actions;
  }
}

export type ReconciliationAction =
  | {
      readonly action: 'resume';
      readonly operationId: string;
      readonly operation: PersistedOperationRecord;
    }
  | {
      readonly action: 'live-elsewhere';
      readonly operationId: string;
      readonly operation: PersistedOperationRecord;
    }
  | {
      readonly action: 'release-then-resume';
      readonly operationId: string;
      readonly operation: PersistedOperationRecord;
    };

function toRecord(resource: ResourceAcquisition): ResourceAcquisitionRecord {
  return { key: resource.key };
}

/**
 * Classify a desired configuration change: volatile
 * candidates follow the upstream in-place semantics; changes that alter a
 * capability contract require a new bindable version; code replacement
 * whose modules cannot hot-swap returns restart-required.
 */
export type ConfigChangeClassification =
  | { readonly kind: 'volatile' }
  | { readonly kind: 'reload'; readonly reason: string }
  | { readonly kind: 'candidate-generation'; readonly reason: string }
  | { readonly kind: 'restart-required'; readonly reason: string };

export function classifyConfigChange(input: {
  readonly affectsCapabilityContract: boolean;
  readonly replacesCode: boolean;
  readonly modulesRequireRestart: boolean;
  readonly volatileOnly: boolean;
}): ConfigChangeClassification {
  if (input.modulesRequireRestart || input.replacesCode)
    return {
      kind: 'restart-required',
      reason: input.modulesRequireRestart
        ? '闭包包含无法热替换的原生插件。'
        : '该插件包的代码替换需要重启进程。'
    };
  if (input.affectsCapabilityContract)
    return {
      kind: 'candidate-generation',
      reason: '能力契约变更需要新的可绑定版本。'
    };
  if (input.volatileOnly) return { kind: 'volatile' };
  return { kind: 'reload', reason: '普通配置变更。' };
}
