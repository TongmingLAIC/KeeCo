import type { MemoryScopeRef } from '@keeco/contracts';
import type { CoreMemoryPort } from '../core-memory.js';
import { CoreMemoryError } from '../core-memory-contract.js';
import { saveDocument, forgetDocument } from '@keeco/linkeemem';

/** The LinkeeMem store uses a singleton document per authorized KeeCo resource.
 * The host retains the command lock, UUID, revision, handoff and audit transaction. */
export function openLinkeeMem<Actor>(store: CoreMemoryPort<Actor>): CoreMemoryPort<Actor> {
  const key = (scope: MemoryScopeRef) => JSON.stringify([scope.kind, scope.id]);
  const save = <T extends { id: string }>(
    resource: MemoryScopeRef,
    text: string,
    commit: (body: string) => Promise<T>
  ) => {
    const scope = resource.kind === 'global' ? 'global' : 'profile';
    const profile = scope === 'global' ? null : key(resource);
    return saveDocument(scope, profile, text, (target, partition, body) => {
      if (target !== scope || partition !== profile) throw new CoreMemoryError('memory_denied');
      return commit(body);
    });
  };

  return {
    get closed() {
      return store.closed;
    },
    close: () => store.close(),
    drain: () => store.drain(),
    authorityHandoff: store.authorityHandoff,
    scopeAccess: store.scopeAccess.bind(store),
    scopes: store.scopes.bind(store),
    listPersonalEntries: store.listPersonalEntries.bind(store),
    writePersonalEntry: store.writePersonalEntry.bind(store),
    list: store.list.bind(store),
    current: store.current.bind(store),
    recordScopes: store.recordScopes.bind(store),
    currentMany: store.currentMany.bind(store),
    document: store.document.bind(store),
    history: store.history.bind(store),
    historyIndex: store.historyIndex.bind(store),
    historyVersion: store.historyVersion.bind(store),
    save(actor, input, source, call) {
      return save(input.scope, input.body, (body) =>
        store.save(actor, { ...input, body }, source, call)
      );
    },
    saveDocument(actor, input, source, call) {
      return save(input.scope, input.memory.text, (text) =>
        store.saveDocument(actor, { ...input, memory: { text } }, source, call)
      );
    },
    forget(actor, input, source, call) {
      // The host resolves a scope-only forget inside its write transaction, including replays.
      const target = input.id ?? key(input.scope);
      return forgetDocument(target, (itemId, hard) => {
        if (!hard || itemId !== target) throw new CoreMemoryError('memory_invalid');
        return store.forget(actor, input, source, call);
      });
    }
  };
}
