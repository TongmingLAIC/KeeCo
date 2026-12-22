/**
 * Human control channel — the node-facing boundary
 * for human input during takeover.
 *
 * Watching is NOT input: this module admits input only from the
 * current CONTROLLER — the lease record is the truth, and the check is a
 * compare-and-swap on the lease's fence. A superseded controller's late
 * input is refused HERE, at the boundary — disabling a UI button is not a
 * control boundary. Coordinate input additionally quotes the frame's
 * transform revision; a rotated/resized capture invalidates it.
 *
 * Input logging: time, action kind and target ref only. Text
 * payloads and key sequences are never written — a login typed during
 * takeover must not persist its keystrokes anywhere.
 */

import type { InteractionStore } from '@keeco/interaction-runtime';
import type { ActionReceipt, HumanControlAction } from '@keeco/interaction-contracts';

/** Opaque controller token issued when a human takeover is granted. */
export interface ControllerToken {
  readonly token: string;
  readonly leaseId: string;
  readonly subjectId: string;
  readonly resourceId: string;
  /** Fence the lease was granted at; any later transfer orphans this token. */
  readonly fence: number;
}

export type ControlRefusal =
  | 'token_unknown'
  | 'lease_dead'
  | 'lease_expired'
  | 'not_controller'
  | 'resource_mismatch'
  | 'not_human_mode'
  | 'fence_stale'
  | 'handoff_pending'
  | 'transform_stale';

/** Where coordinate actions validate their transform against live frames. */
export interface TransformLookup {
  /** Current transform revision for the resource, null when no live frame. */
  currentTransformRevision(resourceId: string): number | null;
}

/** The executor that actually runs admitted actions (service act path). */
export interface ControlExecutor {
  execute(input: {
    action: HumanControlAction;
    controllerToken: ControllerToken;
  }): Promise<{ receipt: ActionReceipt } | { refused: { code: string; message: string } }>;
}

export interface ControlLogEntry {
  readonly at: string;
  readonly actionKind: HumanControlAction['kind'];
  readonly targetRef: string | null;
}

export const CONTROL_LOG_MAX = 256;
export const HANDOFF_PENDING_STATES = [
  'dispatched',
  'executing',
  'awaiting_verification',
  'unknown'
] as const;

export class ControlChannel {
  private readonly tokens = new Map<string, ControllerToken>();
  private readonly pendingControl = new Map<string, Promise<void>>();
  private readonly log: ControlLogEntry[] = [];

  constructor(
    private readonly store: InteractionStore,
    private readonly executor: ControlExecutor,
    private readonly transforms: TransformLookup,
    private readonly now: () => Date = () => new Date(),
    private readonly newToken: () => string = () => {
      throw new Error('controller_token_source_required');
    }
  ) {}

  /** Order mutations across HTTP requests and watch lanes for the same resource.
   * Each operation checks its own lease after the previous operation settles. */
  async withResourceControl<T>(resourceId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.pendingControl.get(resourceId) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pendingControl.set(resourceId, turn);
    try {
      await previous;
      return await run();
    } finally {
      release();
      if (this.pendingControl.get(resourceId) === turn) this.pendingControl.delete(resourceId);
    }
  }

  /** Grant a controller token after LeaseManager.takeover succeeded. */
  grantToken(input: Omit<ControllerToken, 'token'> & { token?: string }): ControllerToken {
    for (const current of this.tokens.values())
      if (
        current.leaseId === input.leaseId &&
        current.subjectId === input.subjectId &&
        current.resourceId === input.resourceId &&
        current.fence === input.fence
      )
        return current;
    const token: ControllerToken = {
      token: input.token ?? this.newToken(),
      leaseId: input.leaseId,
      subjectId: input.subjectId,
      resourceId: input.resourceId,
      fence: input.fence
    };
    this.tokens.set(token.token, token);
    return token;
  }

  /**
   * The A26 boundary: validate the controller token against live lease truth
   * (status, holder identity, mode, fence) — then and only then execute.
   * Refusals say WHERE they happened: `control_boundary` is this channel's
   * CAS verdict (ControlRefusal codes); `executor` passes the downstream
   * admission verdict (authority/service codes) through unchanged.
   */
  async submit(input: {
    token: string;
    action: HumanControlAction;
    expectedSubjectId?: string;
    expectedResourceId?: string;
  }): Promise<
    | { receipt: ActionReceipt }
    | { refused: { at: 'control_boundary'; code: ControlRefusal; message: string } }
    | { refused: { at: 'executor'; code: string; message: string } }
  > {
    const token = this.tokens.get(input.token);
    if (!token) return this.refuse('token_unknown', 'controller token is not known here');
    if (input.expectedSubjectId !== undefined && token.subjectId !== input.expectedSubjectId)
      return this.refuse('not_controller', 'controller token does not belong to this account');
    if (input.expectedResourceId !== undefined && token.resourceId !== input.expectedResourceId)
      return this.refuse('resource_mismatch', 'controller token does not belong to this resource');
    return this.withResourceControl(token.resourceId, () => this.submitCurrent(input));
  }

  private async submitCurrent(input: { token: string; action: HumanControlAction }) {
    const authorized = await this.authorize(input.token);
    if ('refused' in authorized) return authorized;
    const token = authorized.token;
    // Coordinate actions must quote the CURRENT transform revision.
    const coordinate =
      input.action.kind === 'scroll'
        ? input.action.at
        : input.action.kind === 'pointer' || input.action.kind === 'drag'
          ? input.action
          : undefined;
    if (coordinate) {
      const current = this.transforms.currentTransformRevision(token.resourceId);
      if (current === null || coordinate.transformRevision !== current)
        return this.refuse(
          'transform_stale',
          `transform revision ${coordinate.transformRevision} is not the current ${current ?? 'none'}; re-render and re-quote`
        );
    }
    const executed = await this.executor.execute({ action: input.action, controllerToken: token });
    this.appendLog(input.action);
    if ('refused' in executed)
      return {
        refused: {
          at: 'executor' as const,
          code: executed.refused.code,
          message: executed.refused.message
        }
      };
    return executed;
  }

  async authorize(tokenRef: string) {
    const token = this.tokens.get(tokenRef);
    if (!token) return this.refuse('token_unknown', 'controller token is not known here');
    const lease = await this.store.getLease(token.leaseId);
    if (!lease) return this.refuse('token_unknown', 'lease record vanished');
    if (lease.status !== 'active') return this.refuse('lease_dead', `lease is ${lease.status}`);
    const deadlineMs = Date.parse(lease.deadlineAt);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= this.now().getTime())
      return this.refuse('lease_expired', 'controller lease deadline passed');
    if (lease.resourceId !== token.resourceId)
      return this.refuse('resource_mismatch', 'token resource differs from lease');
    if (lease.holder.kind !== 'controller' || lease.holder.subjectId !== token.subjectId)
      return this.refuse('not_controller', 'lease is not held by this controller');
    if (lease.mode !== 'human') return this.refuse('not_human_mode', `lease mode is ${lease.mode}`);
    if (Number(lease.fence) !== token.fence)
      return this.refuse(
        'fence_stale',
        `controller fence ${token.fence} superseded by ${Number(lease.fence)}`
      );
    const resource = await this.store.getResource(token.resourceId);
    if (
      !resource ||
      Number(resource.fence) !== token.fence ||
      !['ready', 'active'].includes(resource.status)
    )
      return this.refuse('fence_stale', 'resource is no longer controllable');
    // Revocation fences queued agent work, but cannot undo a provider call
    // already in progress. Keep human writes out until its outcome is known.
    const pending = await this.store.listOperations({
      resourceId: token.resourceId,
      states: HANDOFF_PENDING_STATES,
      limit: 1
    });
    if (pending.length)
      return this.refuse('handoff_pending', '正在等待先前操作结束，暂不可输入；请稍后重试。');
    return { token };
  }

  /** Privacy-bounded input log: no text, no key sequences, ever. */
  inputLog(): readonly ControlLogEntry[] {
    return this.log;
  }

  /** A fence move orphans every token not matching the new fence. */
  fenceMoved(resourceId: string, newFence: number): void {
    for (const [ref, token] of this.tokens)
      if (token.resourceId === resourceId && token.fence !== newFence) this.tokens.delete(ref);
  }

  tokenCount(): number {
    return this.tokens.size;
  }

  private refuse(
    code: ControlRefusal,
    message: string
  ): { refused: { at: 'control_boundary'; code: ControlRefusal; message: string } } {
    return { refused: { at: 'control_boundary', code, message } };
  }

  private appendLog(action: HumanControlAction): void {
    this.log.push({
      at: this.now().toISOString(),
      actionKind: action.kind,
      targetRef: 'target' in action ? action.target.targetRef : null
    });
    if (this.log.length > CONTROL_LOG_MAX) this.log.splice(0, this.log.length - CONTROL_LOG_MAX);
  }
}
