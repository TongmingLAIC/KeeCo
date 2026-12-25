/**
 * Account-claim reference migration (A03 side).
 *
 * When A02 merges or claims an identity, A03 must move only the references it
 * owns, and only under the merge rules:
 *
 *   - never change a primary key or rewrite resource ownership: sessions,
 *     artifacts and documents keep their owners; a claim never takes over
 *     someone else's sessions or credentials;
 *   - never union two permission sets: enterprise/third-party grants are
 *     re-confirmed by their own authority, not copied;
 *   - sync cursors are principal-scoped, so they are DROPPED and rebuilt,
 *     never re-bound to a new principal (a re-bound cursor would carry the old
 *     authorization generation);
 *   - pending offline writes are never replayed under the old identity: they
 *     are superseded and must be re-submitted;
 *   - personal model preferences move only when the target has none; when both
 *     exist the target stays authoritative and the source is kept as evidence.
 *
 * Every step is executed through a port with an idempotent receipt, so a crash
 * forward-completes instead of repeating side effects.
 */

import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.js';
import type {
  SyncPendingIntent,
  SyncPrincipal,
  SyncResourceKind,
  SyncStateStore
} from './types.js';

export type AccountClaimErrorCode =
  'account_claim_conflict' | 'account_claim_unproven' | 'account_claim_invalid';

export class AccountClaimError extends Error {
  readonly code: AccountClaimErrorCode;
  readonly status: number;
  constructor(code: AccountClaimErrorCode, status: number, message: string) {
    super(message);
    this.name = 'AccountClaimError';
    this.code = code;
    this.status = status;
  }
}

export interface ClaimPrincipal {
  readonly principal: SyncPrincipal;
  readonly accountId: string;
}

export interface ClaimCheckpointRef {
  readonly checkpointId: string;
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
}

export interface ClaimPreference {
  readonly defaultModelId: string | null;
  readonly defaultModelName: string | null;
}

export type AccountClaimStepAction =
  'drop-checkpoint' | 'supersede-intent' | 'move-preference' | 'keep-target-preference';

export interface AccountClaimStep {
  readonly stepId: string;
  readonly action: AccountClaimStepAction;
  /** Checkpoint id, request key, or `preference:<accountId>`. */
  readonly ref: string;
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly detail: string;
}

export interface AccountClaimPlan {
  readonly planId: string;
  readonly tenantId: string;
  readonly from: ClaimPrincipal;
  readonly to: ClaimPrincipal;
  readonly createdAt: string;
  readonly steps: readonly AccountClaimStep[];
  /** sha256 of the planned facts; executing another shape is a conflict. */
  readonly digest: string;
}

export interface AccountClaimInput {
  readonly tenantId: string;
  readonly from: ClaimPrincipal;
  readonly to: ClaimPrincipal;
  /** A02's verified decision: the two identities are the same human. */
  readonly provenSameHuman: boolean;
  readonly checkpoints: readonly ClaimCheckpointRef[];
  readonly openIntents: readonly SyncPendingIntent[];
  readonly fromPreference: ClaimPreference | null;
  readonly toPreference: ClaimPreference | null;
  readonly createdAt: string;
}

export type AccountClaimPlanResult =
  | { readonly status: 'refused'; readonly reason: string; readonly blockers: readonly string[] }
  | { readonly status: 'planned'; readonly plan: AccountClaimPlan };

const stepIdOf = (action: AccountClaimStepAction, ref: string): string => `${action}:${ref}`;

export function planAccountClaim(input: AccountClaimInput): AccountClaimPlanResult {
  if (input.from.accountId === input.to.accountId)
    return {
      status: 'refused',
      reason: 'Source and target are the same account',
      blockers: ['same-account']
    };
  if (!input.provenSameHuman)
    return {
      status: 'refused',
      reason: 'Account claim requires A02 to prove both identities are the same human',
      blockers: ['unproven-identity']
    };

  const steps: AccountClaimStep[] = [];
  for (const checkpoint of input.checkpoints)
    steps.push({
      stepId: stepIdOf(
        'drop-checkpoint',
        `${checkpoint.resourceKind}:${checkpoint.resourceId}:${checkpoint.checkpointId}`
      ),
      action: 'drop-checkpoint',
      ref: checkpoint.checkpointId,
      resourceKind: checkpoint.resourceKind,
      resourceId: checkpoint.resourceId,
      detail: 'Cursor binding is principal-scoped; the target rebuilds from a fresh snapshot'
    });
  for (const intent of input.openIntents)
    steps.push({
      stepId: stepIdOf('supersede-intent', intent.requestKey),
      action: 'supersede-intent',
      ref: intent.requestKey,
      resourceKind: intent.resourceKind,
      resourceId: intent.resourceId,
      detail:
        'Pending write is never replayed under the superseded identity; re-submit under the target'
    });

  if (input.fromPreference !== null) {
    const same =
      input.toPreference !== null &&
      input.toPreference.defaultModelId === input.fromPreference.defaultModelId &&
      input.toPreference.defaultModelName === input.fromPreference.defaultModelName;
    steps.push({
      stepId: stepIdOf(
        input.toPreference === null ? 'move-preference' : 'keep-target-preference',
        `preference:${input.to.accountId}`
      ),
      action: input.toPreference === null ? 'move-preference' : 'keep-target-preference',
      ref: `preference:${input.from.accountId}`,
      resourceKind: 'model-config',
      resourceId: input.from.accountId,
      detail:
        input.toPreference === null
          ? 'Only the source has personal preferences; they move to the target'
          : same
            ? 'Both accounts carry the same preference; the target row stays and the source is evidence'
            : 'Both accounts carry different preferences; the target stays authoritative, no union'
    });
  }

  const body = {
    tenantId: input.tenantId,
    from: input.from,
    to: input.to,
    createdAt: input.createdAt,
    steps
  };
  const digest = `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`;
  return {
    status: 'planned',
    plan: {
      planId: `account-claim:${digest.slice(7, 31)}`,
      tenantId: input.tenantId,
      from: input.from,
      to: input.to,
      createdAt: input.createdAt,
      steps,
      digest
    }
  };
}

export type AccountClaimReceiptStatus = 'applied' | 'skipped' | 'failed';

export interface AccountClaimReceipt {
  readonly planId: string;
  readonly stepId: string;
  readonly action: AccountClaimStepAction;
  readonly ref: string;
  readonly status: AccountClaimReceiptStatus;
  readonly detail?: string;
  readonly recordedAt: string;
}

/**
 * How many stored plans one `claimInFlight` call may scan. Claims are rare,
 * so this is generous; when a tenant exceeds it the answer is the
 * conservative one (see the implementations), never a guessed "idle".
 */
export const CLAIM_IN_FLIGHT_SCAN_LIMIT = 256;

/**
 * A plan is in flight while any step lacks a receipt, or its receipt is
 * `failed` — a failed step stays retryable, so it is not evidence that the
 * claim finished. A plan with no steps has nothing to do and is finished.
 */
export function claimIsUnfinished(
  plan: AccountClaimPlan,
  receipts: readonly AccountClaimReceipt[]
): boolean {
  const statuses = new Map<string, AccountClaimReceiptStatus>();
  for (const receipt of receipts) statuses.set(receipt.stepId, receipt.status);
  return plan.steps.some((step) => {
    const status = statuses.get(step.stepId);
    return status === undefined || status === 'failed';
  });
}

export interface AccountClaimPlanStore {
  create(plan: AccountClaimPlan): Promise<'created' | 'exists'>;
  read(planId: string): Promise<AccountClaimPlan | null>;
  recordReceipt(receipt: AccountClaimReceipt): Promise<'recorded' | 'exists'>;
  listReceipts(planId: string): Promise<AccountClaimReceipt[]>;
  /**
   * Present ⇒ the read-only identity-claim view can answer `claiming` with a
   * durable fact (A01's `identityClaim` gatherer). `true` when a stored plan
   * that involves this account — as SOURCE or as survivor — is still
   * unfinished by `claimIsUnfinished`. Optional so an older store still
   * satisfies the port; absent ⇒ a non-terminal view is reported unavailable
   * instead of guessed idle. Read-only: never creates, settles or retries
   * anything.
   */
  claimInFlight?(tenantId: string, accountId: string): Promise<boolean>;
}

/** What an A03-owned store can actually do during a claim. */
export interface AccountClaimReferencePort {
  /** Drops one checkpoint; false when it was already gone. */
  dropCheckpoint(
    tenantId: string,
    principal: SyncPrincipal,
    checkpoint: ClaimCheckpointRef
  ): Promise<boolean>;
  /**
   * Marks an unsettled intent superseded; false when already settled. With
   * `principal` the store refuses a row queued by anyone else — a claim must
   * supersede exactly the SOURCE identity's pending writes, never the
   * survivor's (tenant-wide supersede would drop both).
   */
  supersedeIntent(
    tenantId: string,
    requestKey: string,
    reason: string,
    principal?: SyncPrincipal
  ): Promise<boolean>;
  /** Moves personal preferences only when the target has none. */
  movePreference(from: ClaimPrincipal, to: ClaimPrincipal): Promise<boolean>;
}

export interface AccountClaimRun {
  readonly planId: string;
  readonly status: 'completed' | 'partial';
  readonly receipts: readonly AccountClaimReceipt[];
}

export class AccountClaimExecutor {
  constructor(
    private readonly store: AccountClaimPlanStore,
    private readonly port: AccountClaimReferencePort,
    private readonly now: () => Date = () => new Date()
  ) {}

  /**
   * Persist the plan first, then execute each step at most once. A crash or a
   * failing step leaves a receipt; re-running forward-completes the plan and
   * never repeats an applied side effect.
   */
  async execute(plan: AccountClaimPlan): Promise<AccountClaimRun> {
    const created = await this.store.create(plan);
    if (created === 'exists') {
      const existing = await this.store.read(plan.planId);
      if (!existing || existing.digest !== plan.digest)
        throw new AccountClaimError(
          'account_claim_conflict',
          409,
          `Plan ${plan.planId} already exists with another shape`
        );
    }
    const receipts = await this.store.listReceipts(plan.planId);
    const done = new Set(
      receipts.filter((receipt) => receipt.status !== 'failed').map((receipt) => receipt.stepId)
    );
    for (const step of plan.steps) {
      if (done.has(step.stepId)) continue;
      const receipt = await this.run(plan, step);
      await this.store.recordReceipt(receipt);
    }
    // Re-read so the returned view is exactly what is durable (a retried step
    // replaces its failed receipt instead of adding a second one).
    const settled = new Set(
      (await this.store.listReceipts(plan.planId))
        .filter((receipt) => receipt.status !== 'failed')
        .map((receipt) => receipt.stepId)
    );
    return {
      planId: plan.planId,
      status: plan.steps.every((step) => settled.has(step.stepId)) ? 'completed' : 'partial',
      receipts: await this.store.listReceipts(plan.planId)
    };
  }

  private async run(plan: AccountClaimPlan, step: AccountClaimStep): Promise<AccountClaimReceipt> {
    const base = {
      planId: plan.planId,
      stepId: step.stepId,
      action: step.action,
      ref: step.ref,
      recordedAt: this.now().toISOString()
    };
    try {
      switch (step.action) {
        case 'drop-checkpoint': {
          const dropped = await this.port.dropCheckpoint(plan.tenantId, plan.from.principal, {
            checkpointId: step.ref,
            resourceKind: step.resourceKind,
            resourceId: step.resourceId
          });
          return { ...base, status: dropped ? 'applied' : 'skipped', detail: step.detail };
        }
        case 'supersede-intent': {
          const superseded = await this.port.supersedeIntent(
            plan.tenantId,
            step.ref,
            `account-claim:${plan.planId}`,
            // Attribution, not just tenancy: the intent must have been
            // queued by the SOURCE principal. A row queued by the survivor
            // is a plan drift and fails this step instead of being dropped.
            plan.from.principal
          );
          return {
            ...base,
            status: superseded ? 'applied' : 'skipped',
            detail: step.detail
          };
        }
        case 'move-preference': {
          const moved = await this.port.movePreference(plan.from, plan.to);
          return { ...base, status: moved ? 'applied' : 'skipped', detail: step.detail };
        }
        case 'keep-target-preference':
          return { ...base, status: 'skipped', detail: step.detail };
      }
    } catch (error) {
      return {
        ...base,
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }
}

/** Personal model preferences (account-scoped, owned by the catalog store). */
export interface ClaimPreferencePort {
  read(accountId: string): Promise<ClaimPreference | null>;
  /** Moves the source row only when the target has none; false otherwise. */
  move(fromAccountId: string, toAccountId: string): Promise<boolean>;
}

/**
 * The A03-owned half of a claim, implemented over the durable sync state.
 * Preferences stay behind an injected port because the catalog store owns
 * them; when the port is absent nothing is moved and the step is skipped.
 */
export class SyncAccountClaimPort implements AccountClaimReferencePort {
  constructor(
    private readonly state: SyncStateStore,
    private readonly preferences?: ClaimPreferencePort,
    private readonly now: () => Date = () => new Date()
  ) {}

  dropCheckpoint(
    tenantId: string,
    principal: SyncPrincipal,
    checkpoint: ClaimCheckpointRef
  ): Promise<boolean> {
    return this.state.deleteCursor(
      {
        tenantId,
        principal,
        resourceKind: checkpoint.resourceKind,
        resourceId: checkpoint.resourceId
      },
      checkpoint.checkpointId
    );
  }

  async supersedeIntent(
    tenantId: string,
    requestKey: string,
    reason: string,
    principal?: SyncPrincipal
  ): Promise<boolean> {
    const settled = await this.state.settleIntent(
      tenantId,
      requestKey,
      {
        status: 'superseded',
        result: { reason },
        settledAt: this.now().toISOString()
      },
      principal
    );
    // Already applied intents stay applied; only unsettled ones are superseded.
    return settled?.settled?.status === 'superseded';
  }

  async movePreference(from: ClaimPrincipal, to: ClaimPrincipal): Promise<boolean> {
    if (!this.preferences) return false;
    return this.preferences.move(from.accountId, to.accountId);
  }
}
