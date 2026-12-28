import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { DocumentStore } from './store.js';

export interface DocumentService {
  readonly store: DocumentStore;
  readonly released: boolean;
  close(): Promise<void>;
}

declare module '@keeco/cordis' {
  interface Context {
    document: DocumentService;
  }
}

/** A scoped admission port over the durable Document authority; never owns its pool. */
export class DocumentHost extends Service {
  readonly store: DocumentStore;
  private readonly pending = new Set<Promise<unknown>>();
  private closing = false;
  private closePromise: Promise<void> | null = null;
  released = false;

  constructor(ctx: Context, store: DocumentStore) {
    super(ctx, 'document');
    this.store = {
      ...(store.authorityHandoff ? { authorityHandoff: store.authorityHandoff } : {}),
      checkReady: () => this.enter(() => store.checkReady()),
      resolveIdentity: (...args) => this.enter(() => store.resolveIdentity(...args)),
      transact: (...args) => this.enter(() => store.transact(...args)),
      readDocument: (...args) => this.enter(() => store.readDocument(...args)),
      readProposal: (...args) => this.enter(() => store.readProposal(...args)),
      listProposals: (...args) => this.enter(() => store.listProposals(...args)),
      readReceipt: (...args) => this.enter(() => store.readReceipt(...args)),
      readRevisionMetadata: (...args) => this.enter(() => store.readRevisionMetadata(...args)),
      ...(store.readCurrentMetadataMany
        ? {
            readCurrentMetadataMany: (
              ...args: Parameters<NonNullable<DocumentStore['readCurrentMetadataMany']>>
            ) => this.enter(() => store.readCurrentMetadataMany!(...args))
          }
        : {}),
      ...(store.readRevisionMetadataMany
        ? {
            readRevisionMetadataMany: (
              ...args: Parameters<NonNullable<DocumentStore['readRevisionMetadataMany']>>
            ) => this.enter(() => store.readRevisionMetadataMany!(...args))
          }
        : {}),
      commitBatch: (...args) => this.enter(() => store.commitBatch(...args))
    };
  }

  private enter<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('Document 插件已关闭。'));
    const task = Promise.resolve().then(work);
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => {});
    return task;
  }

  close(): Promise<void> {
    this.closing = true;
    this.closePromise ??= (async () => {
      await Promise.allSettled([...this.pending]);
      this.released = true;
    })();
    return this.closePromise;
  }
}

export function createDocumentPlugin(store: DocumentStore): Plugin.Object {
  return {
    name: 'keeco-document',
    apply(ctx) {
      const host = new DocumentHost(ctx, store);
      ctx.effect(() => () => host.close(), 'document-operations');
    }
  };
}
