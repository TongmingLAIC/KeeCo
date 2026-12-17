import {
  invocationOf,
  isBindingIntact,
  type ExecutionBinding,
  type InvocationContext
} from '@keeco/agent-runtime';
import { catalogRouteId } from './catalog-routes.js';

/** A user selection belongs to the live holder. It never changes the run's tool or input seal. */
export class RetryModelSelection {
  private pending: { attemptId: string; controller: AbortController } | undefined;
  private selected?: ExecutionBinding;

  constructor(private readonly original: ExecutionBinding) {}

  open(attemptId: string): AbortSignal {
    const controller = new AbortController();
    this.pending = { attemptId, controller };
    return controller.signal;
  }

  close(attemptId: string): void {
    if (this.pending?.attemptId === attemptId) this.pending = undefined;
  }

  select(attemptId: string, binding: ExecutionBinding): boolean {
    const pending = this.pending;
    const owner = this.original.principal;
    const principal = binding.principal;
    const current = this.selected?.model ?? this.original.model;
    if (
      pending?.attemptId !== attemptId ||
      !current ||
      !binding.model ||
      !isBindingIntact(binding) ||
      binding.agent ||
      binding.graph ||
      principal.delegatedBy ||
      principal.subject.kind !== 'user' ||
      principal.tenantId !== owner.tenantId ||
      principal.workspaceId !== owner.workspaceId ||
      principal.subject.id !== owner.subject.id ||
      current.semanticDigest === binding.model.semanticDigest
    )
      return false;
    this.pending = undefined;
    this.selected = binding;
    pending.controller.abort();
    return true;
  }

  resolve(origin: InvocationContext | null) {
    const binding = this.selected;
    if (!binding) return;
    if (
      !origin ||
      origin.bindingDigest !== this.original.closureDigest ||
      !binding.model ||
      !isBindingIntact(binding)
    )
      throw new Error('model_retry_binding_invalid');
    const { tenantId, workspaceId } = binding.principal;
    const selected = invocationOf(
      {
        run: { binding, id: origin.runId, tenantId, workspaceId },
        call: { id: origin.callId },
        command: { capabilityId: 'model.generate' }
      },
      { id: origin.attemptId, generation: origin.generation }
    );
    // Rebuild all model fields together so parameters from the previous model cannot leak.
    const invocation: InvocationContext = {
      ...selected,
      principal: origin.principal,
      bindingDigest: origin.bindingDigest,
      ...(origin.nativeModelDispatch ? { nativeModelDispatch: origin.nativeModelDispatch } : {}),
      ...(origin.sessionId ? { sessionId: origin.sessionId } : {})
    };
    return {
      invocation,
      route: { provider: catalogRouteId(binding.model.providerId), model: binding.model.identifier }
    };
  }
}
