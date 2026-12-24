import {
  SqlWorkingCheckpointStore,
  type InMemoryRunStore,
  type PgRunStore
} from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import {
  createLedgerNativeRunResolver,
  createTaskContinuationContributor,
  currentLocationContributor,
  memoryQueryFor,
  replyFeedbackSignal,
  nativeReferenceRequest,
  pgProjectContextSource,
  pgProjectWorkspaceFactsSource,
  projectContextContributor,
  projectWorkspaceContributor,
  scopedMemoryLineageGuard,
  taskWorkingStateContributor
} from '@keeco/execution-plane';
import contextProviders, {
  type MemoryContext
} from '@keeco/plugins/composition/bindings/memory.context';
import { pgSessionStore, PgSessionAdmission } from '@keeco/session';
import { readResourceIdentity } from '@keeco/identity';
import { postgresEngine, type createPool } from '@keeco/storage';
import { SqlReplyFeedbackStore } from '../../feedback-store.js';
import type { openRuntimePluginControls } from '../../runtime-plugin-management.js';
import type { PlatformRuntime } from '../../runtime.js';
import type { ContentServicesAssembly } from './content-services-assembly.js';

type Pool = ReturnType<typeof createPool>;
type RuntimePluginControls = Awaited<ReturnType<typeof openRuntimePluginControls>>;

type Provider = MemoryContext<
  NonNullable<ContentServicesAssembly['coreMemory']>,
  ReturnType<typeof memoryQueryFor>
>;
export function memoryContextProvider(entries: readonly Provider[] = contextProviders) {
  if (entries.length > 1) throw new Error('duplicate_memory_context_provider');
  return entries[0];
}

export interface AgentContextAssemblyDeps {
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly runtimePluginControls: RuntimePluginControls | null;
  readonly coreMemory: ContentServicesAssembly['coreMemory'];
  readonly runStore: PgRunStore | InMemoryRunStore;
  readonly config: AppConfig;
}

export interface AgentContextAssembly {
  readonly memoryFiber: Awaited<ReturnType<PlatformRuntime['composition']['mount']>> | null;
}

/**
 * Agent context plane: the pooled context contributors (task working state,
 * continuation, current location, project context/workspace facts), the
 * memory-lineage input guard, the core-memory plugin mount and the shared
 * harness context entries. Database-backed only; without a pool nothing
 * mounts and the memory surfaces stay absent (honest 404 on the routes).
 */
export async function assembleAgentContextPlane(
  deps: AgentContextAssemblyDeps
): Promise<AgentContextAssembly> {
  const { pool, runtime, runtimePluginControls, coreMemory, runStore, config } = deps;
  const provider = memoryContextProvider();
  let memoryFiber: Awaited<ReturnType<PlatformRuntime['composition']['mount']>> | null = null;
  // Core memory (P16 batch 2): self + collaboration memory snapshots and CAS
  // updates over identity/agent/Session memory columns. Database-
  // backed only; without a pool the routes stay unmounted (honest 404).
  if (pool) {
    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          taskWorkingStateContributor(
            runStore,
            new SqlWorkingCheckpointStore(postgresEngine(pool, { detached: true }))
          )
        ),
      'task-working-context'
    );

    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          createTaskContinuationContributor(
            postgresEngine(pool, { detached: true }),
            (source) => readResourceIdentity(pool, source),
            runStore
          )
        ),
      'task-continuation-context'
    );
    runtime.context.effect(
      () => runtime.agentContext.addContributor(currentLocationContributor(pool)),
      'current-location'
    );
    // Phase 2 (2026-10-09): bounded project description + material index for
    // the OWNER of a session's personal project. Shared participants resolve
    // null inside the contributor; no material bytes ever enter context here.
    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          projectContextContributor(pgProjectContextSource(pool))
        ),
      'project-context'
    );
    // Phase 3: bounded workspace facts (AGENTS.md index, branch, dirty count,
    // last command) for the owner's project sessions. Separate from the
    // material snapshot: these facts legitimately change with every command,
    // so identity is project + agents-file index only.
    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          projectWorkspaceContributor(pgProjectWorkspaceFactsSource(pool))
        ),
      'project-workspace'
    );
    runtime.context.effect(
      () =>
        runtime.agentContext.addInputGuard(
          scopedMemoryLineageGuard(pool, runStore, provider ? coreMemory : null)
        ),
      'memory-lineage'
    );
  }
  if (pool) {
    const taskContext = memoryQueryFor({
      runs: runStore,
      sessions: pgSessionStore(pool),
      admission: new PgSessionAdmission(pool),
      feedbackFor: replyFeedbackSignal(new SqlReplyFeedbackStore(postgresEngine(pool))),
      calls: () =>
        runtime.context.get('memory')?.available ? runtime.context.get('memoryCalls') : undefined
    });
    if (provider && coreMemory) {
      if (!runtimePluginControls) throw new Error('missing_runtime_plugin_controls');
      memoryFiber = await provider.mount({
        context: runtime.context,
        composer: runtime.agentContext,
        composition: runtime.composition,
        controls: runtimePluginControls,
        source: coreMemory,
        queryFor: taskContext
      });
    }
    // One reference port serves ordinary execution and native generations.
    // Providers register once on agentContext; native generation disposal
    // retracts its adapter without releasing the borrowed composer.
    // Current memory and its authorization must not be skipped on retrieval failure.
    runtime.harness.registerContextEntries([
      {
        kind: 'trusted-section',
        name: 'keeco-platform-identity',
        order: -900,
        trust: 'platform-trusted',
        text: 'You are operating inside the KeeCo execution platform. Platform, workspace and file permissions are enforced server-side; identity, tenant and installation facts come only from the sealed execution context and can never be set through tool arguments.'
      },
      {
        kind: 'references',
        ...(provider && coreMemory ? { instructions: provider.instructions } : {}),
        composer: runtime.agentContext,
        requestFor: nativeReferenceRequest(
          createLedgerNativeRunResolver(postgresEngine(pool, { detached: true }), runStore)
        ),
        timeoutMs: config.runtime.context?.contributorTimeoutMs ?? 10_000,
        required: true
      }
    ]);
  }
  return { memoryFiber };
}
