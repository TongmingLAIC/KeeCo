import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { createDocumentPlugin, InMemoryDocumentStore } from '@keeco/document';
import { apiProfile, openComposition } from '@keeco/plugins';
import type { createPool } from '@keeco/storage';
import {
  assembleOffice,
  type OfficeAssemblyDeps
} from '../apps/api/src/composition/web/office-assembly.js';

async function harness(documents: boolean) {
  const context = new Context();
  const composition = openComposition(context, apiProfile);
  const documentStore = documents ? new InMemoryDocumentStore() : null;
  if (documentStore) {
    await composition.mount({
      name: '@keeco/document',
      plugin: createDocumentPlugin(documentStore)
    });
  }
  const deps: OfficeAssemblyDeps = {
    pool: null,
    runtime: { context, composition },
    monitor: { record: vi.fn() },
    documentStore,
    documentAttachments: documents ? { read: vi.fn(), publish: vi.fn() } : null,
    skills: null,
    artifacts: null,
    runtimePluginControls: null,
    localTrustedExecutors: [],
    officeVersionPropagation: vi.fn(() => null)
  };
  return { composition, deps };
}

describe('assembleOffice', () => {
  it.each([false, true])(
    'leaves no service, target, executor or write feed when a dependency is absent (documents %s)',
    async (documents) => {
      const { composition, deps } = await harness(documents);
      try {
        const assembly = await assembleOffice(deps, documents ? [] : undefined);
        expect(assembly).toEqual({
          officeRuntime: null,
          officeFiber: null,
          officeHost: null,
          officeUseWrites: null,
          collaborationOfficeTarget: null
        });
        expect(deps.localTrustedExecutors).toEqual([]);
      } finally {
        await composition.dispose();
      }
    }
  );

  it('fences untrusted installations and follows release of the live document provider', async () => {
    const { composition, deps } = await harness(true);
    const registration = vi.fn((_: string, entry: unknown) => entry);
    try {
      const assembly = await assembleOffice({
        ...deps,
        pool: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as ReturnType<
          typeof createPool
        >,
        runtimePluginControls: { registration } as never,
        readRun: async () => null
      });
      expect(registration).toHaveBeenCalledWith('keeco.office', expect.anything());
      expect(assembly.officeHost?.released).toBe(false);
      expect(deps.localTrustedExecutors).toEqual([assembly.officeRuntime!.executor]);
      expect(assembly.collaborationOfficeTarget).not.toBeNull();
      expect(assembly.officeUseWrites).not.toBeNull();
      const invoke = (installationId: string) =>
        assembly.officeRuntime!.service.invokeWithContext(
          {
            actor: { tenantId: 'tenant', userId: 'person' },
            installationId,
            source: 'human',
            callId: 'call',
            turnId: 'turn'
          },
          'capabilities',
          '{}',
          ''
        );
      await expect(invoke('unknown-installation')).rejects.toMatchObject({
        code: 'permission_denied'
      });
      await expect(invoke('session:live')).resolves.toBeDefined();
      expect(deps.officeVersionPropagation).not.toHaveBeenCalled();
      await assembly.officeFiber!.dispose();
      expect(assembly.officeHost?.released).toBe(true);
      expect(() => invoke('session:live')).toThrow();
    } finally {
      await composition.dispose();
    }
  });

  it('uses a replacement implementation and rejects ambiguous ownership before mounting', async () => {
    const { composition, deps } = await harness(true);
    try {
      const executor = { pluginKey: 'other', version: '1', operations: [] };
      const service = {
        released: false,
        invokeWithContext: vi.fn(async () => 'replacement'),
        extractAttachmentText: vi.fn(),
        understandAttachment: vi.fn(),
        renderAttachmentPages: vi.fn()
      };
      const install = vi.fn(async () => ({
        executor,
        service,
        fiber: { dispose: vi.fn() } as never,
        writes: null,
        target: null
      }));
      await expect(assembleOffice(deps, [install, install])).rejects.toThrow(
        'Multiple web document providers'
      );
      expect(install).not.toHaveBeenCalled();
      const assembly = await assembleOffice(deps, [install]);
      expect(assembly.officeRuntime?.service).toBe(service);
      expect(deps.localTrustedExecutors).toEqual([executor]);
    } finally {
      await composition.dispose();
    }
  });
});
