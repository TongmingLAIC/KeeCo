import type { Context, Plugin } from '@keeco/cordis';
import type { ExecutionReceipt } from '@keeco/contracts';
import {
  PLUGIN_CAPABILITY_PREFIX,
  type ExecutionRuntimeContext,
  type ExecutionTarget,
  type InvocationContext
} from '@keeco/agent-runtime';

/**
 * Cordis-native execution-side composition for the trusted plugin surface
 * (docs/plans/2026-09-24-plugin-revision-cordis-design.md): every plugin
 * capability dispatch composes its own isolated Fiber subtree under the
 * application root, scoped by the sealed binding digest, and disposes it
 * after the attempt with an owner-confirmed release receipt.
 *
 * Boundary honesty: this scope owns COMPOSITION and LIFECYCLE only. Durable
 * resource owners (Office compute host, installed-MCP owners) keep owning
 * their resources; the effect receipt proves the per-execution surface was
 * torn down, and a failed release is a visible event, never a silent
 * one. Authorization still comes from the sealed binding and the binding
 * authority — the scope adds no second authority.
 */

export interface ExecutionScopeEvent {
  readonly kind: 'composed' | 'released' | 'release_failed';
  readonly scope: string;
  readonly capabilityId: string;
  readonly message?: string;
}

export interface ExecutionScopedTargetOptions {
  /** Application composition root (API runtime or worker root Context). */
  root: Context;
  /** The plugin target executing the operation (unchanged authority). */
  inner: ExecutionTarget;
  onScopeEvent?: (event: ExecutionScopeEvent) => void;
}

export function createExecutionScopedTarget(
  options: ExecutionScopedTargetOptions
): ExecutionTarget {
  const { root, inner } = options;
  const emit = (event: ExecutionScopeEvent): void => {
    options.onScopeEvent?.(event);
  };
  const failureText = (cause: unknown): string =>
    cause instanceof Error ? cause.message : String(cause);

  return {
    id: inner.id,
    kind: inner.kind,
    trusted: inner.trusted,
    canExecute: (capabilityId) => inner.canExecute(capabilityId),
    describeCapability: (capabilityId) => inner.describeCapability(capabilityId),
    async execute(command, runtime?: ExecutionRuntimeContext): Promise<ExecutionReceipt> {
      // Model calls and binding-free calls carry no plugin surface: they pass
      // through untouched — only sealed plugin capabilities get a scope.
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      const digest = invocation?.bindingDigest ?? null;
      if (!command.capabilityId.startsWith(PLUGIN_CAPABILITY_PREFIX) || !digest) {
        return inner.execute(command, runtime);
      }
      const scopeName = `execution.${digest.replace(/^sha256:/, '').slice(0, 24)}`;
      // The digest labels the receipt. The per-call fiber owns the cleanup effect.
      let released = false;
      const mount: Plugin = {
        name: 'keeco-execution-plugin-scope',
        apply(ctx) {
          // Composition bookkeeping owned by this Fiber; real resources stay
          // with their durable owners. Disposal must confirm the receipt.
          ctx.effect(
            () => () => {
              released = true;
            },
            'execution-plugin-surface'
          );
        }
      };
      const fiber = root.plugin(mount);
      emit({ kind: 'composed', scope: scopeName, capabilityId: command.capabilityId });
      let receipt: ExecutionReceipt | null = null;
      let invocationFailure: unknown;
      try {
        receipt = await inner.execute(command, runtime);
      } catch (cause) {
        invocationFailure = cause;
      }
      let releaseFailure: unknown;
      try {
        await fiber.dispose();
        if (!released) throw new Error('执行插件 Cordis 作用域未释放。');
        emit({ kind: 'released', scope: scopeName, capabilityId: command.capabilityId });
      } catch (cause) {
        releaseFailure = cause;
        emit({
          kind: 'release_failed',
          scope: scopeName,
          capabilityId: command.capabilityId,
          message: failureText(cause)
        });
      }
      if (invocationFailure && releaseFailure)
        throw new AggregateError(
          [invocationFailure, releaseFailure],
          'Plugin operation and Cordis scope release both failed'
        );
      if (invocationFailure) throw invocationFailure;
      // A release failure AFTER a settled operation must not falsify the
      // ledger (the call already happened; failing the receipt would invite a
      // blind retry) — it stays visible through the release_failed event.
      return receipt!;
    }
  };
}

/**
 * B09/R10.4 retirement record (§19.2 "只剩有删除条件的单向兼容层"):
 *
 * This per-call Cordis scope serves the LEGACY ledger dispatch loop. Its
 * ownership is composition-lifecycle only — durable resources belong to
 * their owners, and it adds no second authority. After R09 the mapping is
 * exactly one: the legacy loop (whose `canServeRun` guard admits ONLY runs
 * with the explicit legacy composition marker, `composition.publicationId
 * === null`, plus database-less dev runs) → the targets assembled for it.
 * No bridged run dispatches through this wrapper: bridge-path plugin
 * execution composes inside the DSH generation (capability modules under
 * the HarnessHost), and the sealed-unrouted remainder never reaches a
 * legacy target. There is no second capability-fact source here either —
 * canExecute/describeCapability/execute resolve through the inner target,
 * whose plugin capabilities answer from the LiveExecutorRegistry at call
 * time.
 *
 * DELETION CONDITION: when the explicitly-legacy Run population drains to
 * zero (the marker is sealed only by database-less dev submission and
 * historical rows already excluded by the R09 guards), the ledger loop —
 * and with it this scoped wrapper — retires. The bridge path already
 * tracks admission, in-flight leases, and drain through the HarnessHost;
 * this file is the compatibility layer that keeps the remaining legacy
 * runs honest (per-call fiber isolation + owner-confirmed release receipt)
 * until then.
 *
 * Until then, this layer's release receipt remains the F4-visible proof that
 * the per-execution composition was torn down — never a claim about the
 * underlying resources.
 */
