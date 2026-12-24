import { describe, expect, it, vi } from 'vitest';
import { configSchema, type AppConfig } from '@keeco/config';
import type { createPool } from '@keeco/storage';
import delivery from '@keeco/plugins/composition/bindings/notification.delivery';
import { assembleContentServices } from '../apps/api/src/composition/web/content-services-assembly.js';
import type { ModelCatalogCore } from '../apps/api/src/composition/web/model-catalog-assembly.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';
import type { ApiStartupCleanup } from '../apps/api/src/startup-cleanup.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const run = async (text: string, params: unknown[] = []) => {
    queries.push({ text, params });
    return { rows: [] };
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
  return { pool, queries };
}

const testConfig: AppConfig = configSchema.parse({ logging: { level: 'silent' } });

function harness(
  overrides: { pool: Pool | null; full?: boolean },
  assembleServices = assembleContentServices
) {
  const borrowed: Array<{ name: string; close: () => unknown }> = [];
  const documentHost = { store: { marker: 'document-store' }, close: async () => {} };
  const context: Record<string, unknown> = {};
  let mountCalls = 0;
  const runtime = {
    composition: {
      mount: async () => {
        mountCalls += 1;
        context.document = documentHost;
        return { dispose: async () => {} };
      }
    },
    context
  } as unknown as PlatformRuntime;
  let quotaCalls = 0;
  let meterCalls = 0;
  const catalog = overrides.full
    ? {
        secretsBox: {
          encrypt: (plaintext: string) => `sealed:${plaintext}`,
          decrypt: (ciphertext: string) => ciphertext
        } as unknown as ModelCatalogCore['secretsBox'],
        catalogStore: {} as unknown as ModelCatalogCore['catalogStore'],
        catalogCredentials: {} as unknown as ModelCatalogCore['catalogCredentials'],
        modelPolicy: {} as unknown as ModelCatalogCore['modelPolicy']
      }
    : {
        secretsBox: null,
        catalogStore: null,
        catalogCredentials: null,
        modelPolicy: null
      };
  const assemble = () =>
    assembleServices({
      pool: overrides.pool,
      runtime,
      startupCleanup: {
        borrow: (name: string, close: () => unknown) => {
          borrowed.push({ name, close });
        }
      } as ApiStartupCleanup,
      artifacts: testConfig.artifacts,
      knowledge: testConfig.knowledge,
      ...catalog,
      traceSink: null,
      quotaGuard: () => {
        quotaCalls += 1;
        return { enforceRequest: async () => {} } as never;
      },
      usageMeter: () => {
        meterCalls += 1;
        return {} as never;
      }
    });
  return {
    assemble,
    borrowed,
    documentHost,
    mountCalls: () => mountCalls,
    quotaCalls: () => quotaCalls,
    meterCalls: () => meterCalls
  };
}

describe('assembleContentServices', () => {
  it('preserves other services without the knowledge provider and rejects ambiguous replacements', async () => {
    vi.resetModules();
    const { default: entries } =
      await import('@keeco/plugins/composition/bindings/knowledge.provider');
    const removed = entries.splice(0);
    try {
      expect(removed).toHaveLength(1);
      const { assembleContentServices: withoutKnowledge } =
        await import('../apps/api/src/composition/web/content-services-assembly.js');
      const { selectKnowledgeProvider } =
        await import('@keeco/plugins/composition/knowledge-provider');
      expect(() => selectKnowledgeProvider([...removed, ...removed])).toThrow(
        'duplicate_knowledge_provider'
      );
      const { pool } = fakePool();
      const next = await harness({ pool }, withoutKnowledge).assemble();
      expect(next.knowledge).toBeNull();
      expect(next.documentStore).not.toBeNull();
      expect(next.coreMemory).not.toBeNull();
    } finally {
      entries.push(...removed);
      vi.resetModules();
    }
  });

  it('keeps every surface unmounted without a database', async () => {
    const h = harness({ pool: null });
    const assembly = await h.assemble();
    expect(h.mountCalls()).toBe(0);
    expect(h.borrowed).toEqual([]);
    expect(assembly).toEqual({
      documentFiber: null,
      documentPluginHost: null,
      documentStore: null,
      notifications: null,
      coreMemory: null,
      knowledge: null,
      asr: null,
      enterpriseSpeechBinding: undefined,
      speechModels: undefined
    });
  });

  it('mounts the document plugin and pool-backed services without catalog credentials', async () => {
    const { pool } = fakePool();
    const h = harness({ pool });
    const assembly = await h.assemble();
    expect(h.mountCalls()).toBe(1);
    expect(h.borrowed.map((entry) => entry.name)).toEqual(['document']);
    expect(assembly.documentPluginHost).toBe(h.documentHost);
    expect(assembly.documentStore).toBe(h.documentHost.store);
    expect(assembly.notifications).not.toBeNull();
    expect(assembly.coreMemory).not.toBeNull();
    expect(assembly.knowledge).not.toBeNull();
    expect(assembly.asr).toBeNull();
    expect(assembly.enterpriseSpeechBinding).toBeUndefined();
    expect(assembly.speechModels).toBeUndefined();
  });

  it('keeps storage-backed services running without a notification delivery provider', async () => {
    const { pool } = fakePool();
    const entries = delivery.splice(0);
    try {
      expect(entries).toHaveLength(1);
      const assembly = await harness({ pool }).assemble();
      expect(assembly.notifications).toBeNull();
      expect(assembly.documentStore).not.toBeNull();
      expect(assembly.coreMemory).not.toBeNull();
      delivery.push(...entries, ...entries);
      await expect(harness({ pool }).assemble()).rejects.toThrow('ambiguous_notification_delivery');
    } finally {
      delivery.splice(0, delivery.length, ...entries);
    }
  });

  it('builds the speech plane with full catalog access and resolves budget ports lazily', async () => {
    const { pool } = fakePool();
    const h = harness({ pool, full: true });
    const assembly = await h.assemble();
    expect(assembly.asr).not.toBeNull();
    expect(assembly.enterpriseSpeechBinding).not.toBeUndefined();
    expect(assembly.speechModels).not.toBeUndefined();
    expect(h.quotaCalls()).toBe(0);
    expect(h.meterCalls()).toBe(0);
  });
});
