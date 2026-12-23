/**
 * Human control port — adapts the browser driver into the
 * ports ClientPortService requires: the control-channel executor that runs
 * CAS-admitted human input against the live browser, the fresh observation
 * after handback, view facts for negotiation and the live transform revision.
 *
 * Envelope identity for human input (the composition owns these fields; a
 * client never supplies them): invocationId/operationId are minted per action,
 * subjectId/leaseId/fence come from the CAS-validated controller token, and
 * runId is a per-controller-lease session id minted on first use — it
 * identifies the human control stream, not an agent-runtime run. policyRevision
 * and grantRef name the actual authority for human input: the controller lease
 * at its fence, not a run grant.
 */

import { newEntityId } from '@keeco/ids';
import { actionArgsDigest } from '@keeco/interaction-runtime';
import type { InteractionStore, TrustedExecutionEnvelope } from '@keeco/interaction-runtime';
import type {
  ActionReceipt,
  HumanControlAction,
  ObservedTarget,
  ResourceBinding,
  SemanticAction
} from '@keeco/interaction-contracts';
import type { BrowserDriverProvider } from '@keeco/interaction-runtime';
import type { ControllerToken, ControlExecutor, TransformLookup } from '@keeco/interaction-view';
import type { ViewFacts } from '@keeco/interaction-client';

/** Presentation-only features the cdp-screencast transport grants. */
const SCREENCEAST_PRESENTATION = ['zoom'];

const HUMAN_ACTION_TIMEOUT_MS = 60_000;

export interface BrowserHumanPortDeps {
  readonly store: InteractionStore;
  readonly provider: Pick<
    BrowserDriverProvider,
    | 'act'
    | 'observe'
    | 'describe'
    | 'surfaceRevision'
    | 'transformRevision'
    | 'humanDrag'
    | 'cancelHumanDrag'
  >;
  readonly native?: boolean;
  readonly prepareAction?: (
    action: SemanticAction,
    envelope: TrustedExecutionEnvelope
  ) => Promise<SemanticAction>;
  /**
   * Enterprise use-boundary guard (AGENTS.md 企业策略跟随具体资源及操作):
   * human input and live observation on a resource sealed to an enterprise
   * attach endpoint re-verify the exact registry row + live membership before
   * touching the page — the same verdict the tool face enforces. Optional
   * only because compositions without any enterprise overlay can never seal
   * such a resource; when wired (production app composition), every entry
   * below runs it.
   */
  readonly useGuard?: (input: {
    subjectId: string;
    resourceId: string;
  }) => Promise<
    { allowed: true } | { refused: { code: string; message: string; recovery: string } }
  >;
}

/** Enterprise revocation as the human face reports it — a domain refusal. */
const ENTERPRISE_REVOKED = 'authorization_revoked';

/** Ports for the ClientPortService context, over a live browser driver. */
export class BrowserHumanPort implements ControlExecutor, TransformLookup {
  /** Per-controller-lease human session ids (the envelope runId slot). */
  private readonly humanSessionIds = new Map<string, string>();

  constructor(private readonly deps: BrowserHumanPortDeps) {}

  /** ControlExecutor: run one CAS-admitted human action on the live browser. */
  async execute(input: {
    action: HumanControlAction;
    controllerToken: ControllerToken;
  }): Promise<{ receipt: ActionReceipt } | { refused: { code: string; message: string } }> {
    const guard = await this.guardFor(input.controllerToken.resourceId, {
      subjectId: input.controllerToken.subjectId
    });
    if (guard) return { refused: guard };
    const binding = await this.bindingFor(input.controllerToken.resourceId);
    if ('refused' in binding) return binding;
    const target = targetOf(input.action);
    const envelope: TrustedExecutionEnvelope = {
      invocationId: newEntityId(),
      operationId: newEntityId(),
      subjectId: input.controllerToken.subjectId,
      runId: this.sessionId(input.controllerToken.leaseId),
      binding: binding.binding,
      leaseId: input.controllerToken.leaseId,
      fence: input.controllerToken.fence,
      ...(target ? { expected: target } : {}),
      argsDigest: actionArgsDigest(input.action),
      policyRevision: `human-control:${input.controllerToken.fence}`,
      deadline: new Date(Date.now() + HUMAN_ACTION_TIMEOUT_MS).toISOString(),
      initiator: 'human',
      grantRef: `controller-lease:${input.controllerToken.leaseId}`
    };
    try {
      if (this.deps.native && input.action.kind === 'scroll' && 'deltaX' in input.action)
        return {
          refused: {
            code: 'capability_unavailable',
            message: 'Native window scroll requires a single axis'
          }
        };
      const liveDrag =
        input.action.kind === 'drag' && 'stream' in input.action ? input.action : null;
      if (liveDrag && (this.deps.native || !this.deps.provider.humanDrag))
        return {
          refused: { code: 'capability_unavailable', message: 'Live browser drag unavailable' }
        };
      const action =
        liveDrag ?? (await this.deps.prepareAction?.(input.action, envelope)) ?? input.action;
      const currentGuard = await this.guardFor(input.controllerToken.resourceId, {
        subjectId: input.controllerToken.subjectId
      });
      if (currentGuard) return { refused: currentGuard };
      // Grounding a native frame may wait for macOS. Control may have moved
      // meanwhile; validate the same lease/fence immediately before input.
      const lease = await this.deps.store.getLease(input.controllerToken.leaseId);
      const resource = await this.deps.store.getResource(input.controllerToken.resourceId);
      if (
        !lease ||
        !resource ||
        lease.status !== 'active' ||
        lease.deadlineAt <= new Date().toISOString() ||
        lease.mode !== 'human' ||
        lease.holder.kind !== 'controller' ||
        lease.holder.subjectId !== input.controllerToken.subjectId ||
        lease.resourceId !== resource.id ||
        Number(lease.fence) !== input.controllerToken.fence ||
        Number(resource.fence) !== input.controllerToken.fence ||
        !['ready', 'active'].includes(resource.status)
      )
        return { refused: { code: 'not_controller', message: '控制权已改变，请重新接管。' } };
      if (liveDrag && this.deps.provider.humanDrag)
        return {
          receipt: await this.deps.provider.humanDrag(
            liveDrag,
            envelope,
            AbortSignal.timeout(HUMAN_ACTION_TIMEOUT_MS)
          )
        };
      const receipt = await this.deps.provider.act(
        { action },
        { ...envelope, argsDigest: actionArgsDigest(action), expected: targetOf(action) },
        AbortSignal.timeout(HUMAN_ACTION_TIMEOUT_MS)
      );
      // A rejected receipt is a domain answer, not an executor refusal — the
      // client vocabulary sees execution:'rejected' with its error code.
      return { receipt };
    } catch (error) {
      return { refused: driverRefusal(error) };
    }
  }

  /** observeFresh for ClientPortService.resume: the agent continues from here. */
  async observeFresh(resourceId: string): Promise<{ observationId: string }> {
    await this.deps.provider.cancelHumanDrag?.(resourceId);
    const observation = await this.observeLive(resourceId, ['dom']);
    return { observationId: observation.observationId };
  }

  /**
   * Full live observation for the owner-facing surface (§12.3 目标标注) — the
   * same provider path the agent's observe rides, read-only, so it stays
   * available during human control (A07: both sides keep their eyes on).
   */
  async observeLive(
    resourceId: string,
    modes: readonly ('dom' | 'image')[]
  ): Promise<import('@keeco/interaction-contracts').Observation> {
    const binding = await this.bindingFor(resourceId);
    if ('refused' in binding) throw new Error(binding.refused.message);
    const resource = await this.deps.store.getResource(resourceId);
    const guard = await this.guardFor(resourceId, {
      subjectId: resource?.ownerSubjectId ?? ''
    });
    if (guard) throw new Error(guard.message);
    const envelope: TrustedExecutionEnvelope = {
      invocationId: newEntityId(),
      operationId: newEntityId(),
      subjectId: resource?.ownerSubjectId ?? newEntityId(),
      runId: this.sessionId(`handback:${resourceId}`),
      binding: binding.binding,
      leaseId: newEntityId(),
      fence: Number(resource?.fence ?? 0),
      argsDigest: '0'.repeat(64),
      policyRevision: `handback:${Number(resource?.fence ?? 0)}`,
      deadline: new Date(Date.now() + HUMAN_ACTION_TIMEOUT_MS).toISOString(),
      initiator: 'human',
      grantRef: `resource-owner:${resourceId}`
    };
    return this.deps.provider.observe(
      binding.binding,
      { modes: modes.map((mode) => (this.deps.native && mode === 'dom' ? 'ax' : mode)) },
      envelope,
      AbortSignal.timeout(HUMAN_ACTION_TIMEOUT_MS)
    );
  }

  /**
   * View facts: live-session × provider capability, at the resource fence.
   * A revoked enterprise endpoint reports unavailable — view negotiation
   * then refuses honestly, so watch tickets and screencast lanes die at the
   * next negotiation instead of streaming a revoked resource's pixels.
   */
  async viewFacts(_resourceId: string, _subjectId: string): Promise<ViewFacts> {
    const resource = await this.deps.store.getResource(_resourceId);
    const capabilities = await this.deps.provider.describe();
    const guard = await this.guardFor(_resourceId, { subjectId: _subjectId });
    const live =
      capabilities.available && this.deps.provider.surfaceRevision(_resourceId) !== null && !guard;
    return {
      viewTransports: live ? [...capabilities.viewTransports] : [],
      available: live,
      ...(live
        ? {}
        : {
            availabilityReason: guard ? guard.message : reasonFor(capabilities.availabilityReason)
          }),
      grantedPresentation: new Set(live ? SCREENCEAST_PRESENTATION : []),
      fence: Number(resource?.fence ?? 0)
    };
  }

  /** Enterprise use-boundary: null = allowed; a refusal = the guard verdict. */
  private async guardFor(
    resourceId: string,
    identity: { subjectId: string }
  ): Promise<{ code: string; message: string } | null> {
    const guard = this.deps.useGuard;
    if (!guard) return null;
    const verdict = await guard({ subjectId: identity.subjectId, resourceId });
    if ('allowed' in verdict) return null;
    return { code: ENTERPRISE_REVOKED, message: verdict.refused.message };
  }

  /** Live surface revision; null when no live browser session. */
  currentTransformRevision(resourceId: string): number | null {
    return (
      this.deps.provider.transformRevision?.(resourceId) ??
      this.deps.provider.surfaceRevision(resourceId)
    );
  }

  private sessionId(leaseId: string): string {
    let id = this.humanSessionIds.get(leaseId);
    if (!id) {
      id = newEntityId();
      this.humanSessionIds.set(leaseId, id);
    }
    return id;
  }

  /** Binding for driver calls: current activation of a known resource. */
  private async bindingFor(
    resourceId: string
  ): Promise<{ binding: ResourceBinding } | { refused: { code: string; message: string } }> {
    const resource = await this.deps.store.getResource(resourceId);
    if (!resource)
      return {
        refused: { code: 'resource_unknown', message: `no resource ${resourceId}` }
      };
    const activation = await this.deps.store.currentActivation(resourceId);
    if (!activation)
      return {
        refused: { code: 'activation_missing', message: 'resource has no current activation' }
      };
    return {
      binding: {
        resourceId,
        activationId: activation.id,
        generation: Number(activation.generation),
        nodeId: resource.nodeId,
        providerId: resource.launchSpec.providerId,
        providerVersion: resource.launchSpec.providerVersion
      }
    };
  }
}

/** The action's target ref/revision rides the envelope for staleness checks. */
function targetOf(action: SemanticAction): ObservedTarget | undefined {
  if (!('target' in action) || !action.target) return undefined;
  return action.target;
}

function driverRefusal(error: unknown): { code: string; message: string } {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    'message' in error &&
    typeof error.code === 'string' &&
    typeof error.message === 'string'
  ) {
    return { code: error.code.slice(0, 100), message: error.message.slice(0, 200) };
  }
  const text = error instanceof Error ? error.message : String(error);
  // Driver refusals are thrown as '<code>: <detail>' (launch/observe/act).
  const [head, ...rest] = text.split(':');
  const detail = rest.join(':').trim() || text;
  return {
    code: /^[a-z_]+$/.test(head ?? '') ? head! : 'driver_error',
    message: detail.slice(0, 200)
  };
}

function reasonFor(providerReason: string | undefined): string {
  return providerReason ?? 'no live browser session for this resource';
}
