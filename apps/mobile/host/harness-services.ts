import { withRecordedResultOwners } from '@keeco/plugins/composition/recorded-results';
import type { Context } from '@keeco/cordis';
import type { AgentContextService } from '@keeco/agent-context';
import type { MobileRuntimeService } from '@keeco/plugins/composition/bindings/mobile.runtime';
import {
  coreMemoryHistoryAuthority,
  coreMemoryInputGuard,
  memoryQueryFor,
  type MemoryCallReader,
  recordedHistoryAuthorizer,
  SessionEvidenceReader,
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
export async function installRuntimeServices(input: {
  context: Context;
  composer: AgentContextService;
  services: readonly MobileRuntimeService[];
  stores: TrustedSessionStores;
  messages: SessionModelMessages;
  ledger: LocalRunLedger;
  driver: MobileSqliteDriver;
}) {
  const { context, composer, stores, messages, ledger } = input;
  let calls: MemoryCallReader | undefined;
  const generation = { context, composer, configureMemory };
  for (const service of input.services) await service.install?.(generation);
  return { calls };

  async function configureMemory(
    provider: NonNullable<ReturnType<ConstructorParameters<typeof MemoryCallService>[1]['memory']>>,
    instructions: NonNullable<
      NonNullable<Parameters<typeof registerReferenceComposer>[2]>['instructions']
    >
  ) {
    if (calls) throw new Error('Duplicate mobile memory context');
    const evidence: SessionEvidenceReader = new SessionEvidenceReader({
      store: stores.sessions,
      messages,
      authorizeSources: recordedHistoryAuthorizer(
        withRecordedResultOwners({
          memory: { history: coreMemoryHistoryAuthority(() => provider) }
        }),
        { runs: stores.runs, reader: () => evidence }
      )
    });
    const taskContext = memoryQueryFor({
      runs: stores.runs,
      sessions: stores.sessions,
      admission: stores.admission,
      calls: () => context.get('memoryCalls')
    });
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
      instructions,
      requestFor: nativeReferenceRequest(
        createLedgerNativeRunResolver(sqliteEngine(input.driver), stores.runs)
      ),
      timeoutMs: 5000,
      required: true
    });
    calls = new MemoryCallService(context, {
      sessions: stores.sessions,
      runs: stores.runs,
      ledger,
      memory: () => provider
    });
    return taskContext;
  }
}
