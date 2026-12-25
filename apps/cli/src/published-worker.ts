import type { Pool } from 'pg';
import type { ExecutionTarget } from '@keeco/agent-runtime';
import {
  composeExecutionWorker,
  type ExecutionWorker,
  type ExecutionWorkerOptions,
  type ProvidedWorkerCapabilities
} from '@keeco/execution-plane';
import type { WorkerCapabilityRegistrations } from '@keeco/execution-plane';
import {
  executionCompositionScope,
  publishedEntriesForRole,
  prepareOwnedPublishedComposition,
  type CompositionArtifactVerifier,
  type CompositionPublicationStore,
  type PreparedCompositionOwner,
  type TrustedPublishedModule
} from '@keeco/plugins';

/** Compiled into this deployment; target code and Cordis plugin share one pin. */
export interface WorkerPublishedModule extends TrustedPublishedModule {
  readonly targets?: readonly ExecutionTarget[];
}

export interface PublishedExecutionWorker {
  readonly worker: ExecutionWorker;
  readonly owner: PreparedCompositionOwner;
  /** Stop new Run admission while already bound Runs continue. */
  drain(): Promise<void>;
  /** False means bound Runs still require this mounted owner. */
  close(): Promise<boolean>;
}

/** Keep an old owner alive until its bound Runs settle after a stop request. */
export async function runPublishedExecutionWorker(
  candidate: PublishedExecutionWorker,
  stopRequested: Promise<void>,
  retryMs = 5_000
): Promise<void> {
  candidate.worker.start();
  await stopRequested;
  await candidate.drain();
  while (!(await candidate.close()))
    await new Promise<void>((resolve) => setTimeout(resolve, retryMs));
}

/** Mount verified first-party code, then compose the real execution service. */
export async function composePublishedExecutionWorker(options: {
  workerOptions: Omit<
    ExecutionWorkerOptions,
    'pool' | 'compositionAdmission' | 'publishedTargets' | 'beforePass'
  >;
  pool: Pool;
  store: CompositionPublicationStore;
  publicationId: string;
  ownerId: string;
  ownerLeaseTtlMs: number;
  onLeaseLost?: () => void;
  /** Continuous process entry starts dispatch before publishing its ready receipt. */
  startBeforeReady?: boolean;
  modules: readonly WorkerPublishedModule[];
  verifyArtifact: CompositionArtifactVerifier;
  /**
   * The process's unified host owner. When present, its active
   * generation must run THIS publication — a Worker whose harness generation
   * diverged from the publication it claims never reaches readiness.
   */
  harness?: { readonly activeGeneration?: { readonly publicationId: string } | undefined };
  /**
   * Owner-mountable capability rows built before preparation (B01
   * consume-refactor). The owner composition mounts each row ONCE; the
   * execution worker then consumes those instances instead of mounting a
   * second copy.
   */
  capabilityRegistrations?: WorkerCapabilityRegistrations;
}): Promise<PublishedExecutionWorker> {
  const { config, context } = options.workerOptions;
  // Only a MOUNTED generation that disagrees is a mismatch; no generation
  // yet (registrations queued) is the normal pre-mount ordering.
  if (
    options.harness?.activeGeneration &&
    options.harness.activeGeneration.publicationId !== options.publicationId
  )
    throw new Error(
      'Published execution worker harness generation does not match the publication being mounted'
    );
  const scope = executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
  const profile = await options.store.get(options.publicationId);
  if (!profile) throw new Error('Unknown composition publication');
  const enabledModules = new Set(
    publishedEntriesForRole(profile, 'worker')
      .filter((entry) => !entry.disabled)
      .map((entry) => entry.name)
  );
  const owner = await prepareOwnedPublishedComposition({
    store: options.store,
    context,
    scope,
    publicationId: options.publicationId,
    ownerId: options.ownerId,
    role: 'worker',
    leaseTtlMs: options.ownerLeaseTtlMs,
    modules: options.modules,
    verifyArtifact: options.verifyArtifact,
    ...(options.workerOptions.kernel ? { ports: options.workerOptions.kernel.ports } : {}),
    ...(options.onLeaseLost ? { onLeaseLost: options.onLeaseLost } : {})
  });
  // B01 consume-refactor: project the owner-mounted services into the
  // payload composeExecutionWorker consumes, then bind the deferred ports
  // (quota/meter) from the single mounted budget instance.
  let providedCapabilities: ProvidedWorkerCapabilities | undefined;
  if (options.capabilityRegistrations) {
    const serviceKeys: Readonly<Record<string, string>> = {
      '@keeco/execution-plane/budget': 'budget',
      '@keeco/document': 'document',
      '@keeco/agent-context': 'agentContext',
      '@keeco/websearch': 'websearch',
      '@keeco/execution-plane/native-tools': 'nativeAgentTools'
    };
    const mounted: Record<string, unknown> = {};
    for (const entry of publishedEntriesForRole(profile, 'worker')) {
      if (entry.disabled) continue;
      const key = serviceKeys[entry.name];
      if (!key) continue;
      const fiber = owner.fibers.get(entry.id);
      if (!fiber) continue;
      mounted[entry.name] = (fiber.ctx as unknown as Record<string, unknown>)[key];
    }
    providedCapabilities = options.capabilityRegistrations.provided(mounted);
    if (providedCapabilities.budget)
      options.capabilityRegistrations.bindBudget(providedCapabilities.budget);
  }
  let worker: ExecutionWorker | null = null;
  try {
    worker = await composeExecutionWorker({
      ...options.workerOptions,
      ...(providedCapabilities ? { providedCapabilities } : {}),
      pool: options.pool,
      compositionAdmission: {
        scope,
        localPublicationId: options.publicationId,
        owner: { ownerId: owner.claim.ownerId, fence: owner.claim.fence, role: 'worker' },
        scopeFor: executionCompositionScope
      },
      publishedTargets: options.modules.flatMap((module) =>
        enabledModules.has(module.name) ? (module.targets ?? []) : []
      ),
      beforePass: async () => {
        const head = await options.store.head(scope);
        if (
          head.publicationId !== options.publicationId ||
          !(await options.store.isReady(owner.claim, new Date()))
        )
          throw new Error('Published execution worker is not the ready admission owner');
      }
    });
    if (options.startBeforeReady) worker.start();
    // C11.6 readiness receipt: the owner composition's every enabled
    // worker-role row must be ACTIVE (role-required capabilities loaded and
    // adapted) before the ready receipt is written — a Worker that could
    // only mount part of its execution closure never reaches readiness
    // (V72), with the missing rows named.
    const mounted = owner.composition.snapshot();
    const inactive = mounted
      .filter((row) => !row.active && enabledModules.has(row.name))
      .map((row) => `${row.name} (${row.id})`);
    if (inactive.length > 0)
      throw new Error(
        `Published worker readiness refused: role rows not active: ${inactive.join(', ')}`
      );
    // R07.6: the ready receipt also requires an ACTIVE harness generation
    // running this exact publication. Candidate time tolerates a
    // not-yet-mounted generation (registrations queue before mount), but a
    // formal release is never "ready" while no generation is live.
    if (
      options.harness &&
      options.harness.activeGeneration?.publicationId !== options.publicationId
    )
      throw new Error(
        'Published worker readiness refused: no active harness generation runs this publication'
      );
    if (!(await owner.acknowledgeReady()))
      throw new Error('Published execution owner lost its lease before worker readiness');
  } catch (cause) {
    try {
      const released = await owner.dispose(() => worker?.close() ?? Promise.resolve());
      if (!released) throw new Error('Failed worker candidate remains mounted', { cause });
    } catch (cleanupError) {
      throw new AggregateError(
        [cause, cleanupError],
        'Published worker preparation and cleanup both failed',
        { cause: cleanupError }
      );
    }
    throw cause;
  }
  if (!worker) throw new Error('Published worker was not assembled');
  const readyWorker = worker;
  return {
    worker: readyWorker,
    owner,
    async drain() {
      await options.store.drain(owner.claim, new Date());
    },
    async close() {
      await options.store.drain(owner.claim, new Date());
      return owner.dispose(() => readyWorker.close());
    }
  };
}
