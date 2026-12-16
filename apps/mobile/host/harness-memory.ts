import type { Context } from '@keeco/cordis';
import type { AgentContextService } from '@keeco/agent-context';
import {
  createMemoryContextPlugin,
  memoryPreferenceInstructions,
  memoryWriteContributor,
  type ResourceMemoryProvider,
  type MemoryCommands,
  type MemoryWritePolicySource
} from '@keeco/plugins/memory/portable';
import {
  coreMemoryInputGuard,
  memoryQueryFor,
  type MemoryFeedback,
  SessionEvidenceReader,
  withCoreMemoryEvidence,
  MemoryCallService
} from '@keeco/execution-plane/memory-portable';
import {
  nativeReferenceRequest,
  registerReferenceComposer,
  createLedgerNativeRunResolver
} from '@keeco/execution-plane/harness-portable';
import { sqliteEngine } from '@keeco/storage/driver';
import type { SessionModelMessages } from '@keeco/execution-plane/portable';
import type { LocalRunLedger } from '@keeco/plugin-platform/portable';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';

/** Shared selection, dispatch validation and recorded-call authority in the native generation. */
export async function configureMobileMemoryRuntime(input: {
  context: Context;
  composer: AgentContextService;
  provider: ResourceMemoryProvider & MemoryCommands & MemoryWritePolicySource;
  stores: TrustedSessionStores;
  messages: SessionModelMessages;
  ledger: LocalRunLedger;
  feedbackFor?: MemoryFeedback;
  driver: MobileSqliteDriver;
}) {
  const { context, composer, provider, stores, messages, ledger } = input;
  const evidence: SessionEvidenceReader = new SessionEvidenceReader({
    store: stores.sessions,
    messages,
    authorizeSources: withCoreMemoryEvidence(
      async (_run, sources) => sources.map(() => 'unsupported' as const),
      () => provider,
      { runs: stores.runs, reader: () => evidence }
    )
  });
  const taskContext = memoryQueryFor({
    runs: stores.runs,
    sessions: stores.sessions,
    admission: stores.admission,
    feedbackFor: input.feedbackFor,
    calls: () => context.get('memoryCalls')
  });
  await context.plugin(
    createMemoryContextPlugin({
      memory: provider,
      composer,
      queryFor: taskContext
    })
  );
  context.effect(
    () => composer.addContributor(memoryWriteContributor(provider)),
    'mobile-memory-write-policy'
  );
  context.effect(
    () =>
      composer.addInputGuard(
        coreMemoryInputGuard(
          stores.runs,
          () => provider,
          () => evidence
        )
      ),
    'mobile-memory-input'
  );
  registerReferenceComposer(context, composer, {
    instructions: memoryPreferenceInstructions,
    requestFor: nativeReferenceRequest(
      createLedgerNativeRunResolver(sqliteEngine(input.driver), stores.runs)
    ),
    timeoutMs: 5000,
    required: true
  });
  const calls = new MemoryCallService(context, {
    sessions: stores.sessions,
    runs: stores.runs,
    ledger,
    memory: () => provider
  });
  return { calls };
}
