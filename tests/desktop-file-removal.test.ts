import { Context } from '@keeco/cordis';
import { openComposition, personalLocalProfile } from '@keeco/plugins/composition';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('@keeco/plugins/composition/bindings/desktop.files');
  vi.doUnmock('@keeco/plugins/composition/bindings/desktop.path-search');
  vi.resetModules();
});

it.each(['desktop.files', 'desktop.path-search'])(
  'hides local search after removing %s',
  async (slot) => {
    vi.resetModules();
    if (slot === 'desktop.files')
      vi.doMock('@keeco/plugins/composition/bindings/desktop.files', () => ({ default: [] }));
    else
      vi.doMock('@keeco/plugins/composition/bindings/desktop.path-search', () => ({ default: [] }));
    const { mountDesktopFilePlugins } = await import('../apps/api/src/desktop-file-plugins.js');
    const { localProjectContextSource } = await import('../apps/api/src/local-project-context.js');
    const context = new Context();
    const composition = openComposition(context, personalLocalProfile);
    try {
      const files = await mountDesktopFilePlugins({
        composition,
        platform: 'darwin',
        channel: {
          id: 'test',
          state: async () => 'available',
          current: async () => ({ keyId: 'test', key: new Uint8Array(32) }),
          historical: async () => null,
          close: async () => {},
          chooseProjectDirectory: async () => null,
          openManagedDocument: async () => 'opened'
        },
        authority: () => ({
          resolve: async () => null,
          assert: async () => {
            throw new Error('no installation');
          },
          withCommit: async () => {
            throw new Error('no installation');
          }
        }),
        installationId: () => undefined,
        owner: async () => null,
        store: () => undefined
      });
      if (slot === 'desktop.files') expect(files).toBeUndefined();
      else {
        expect(files?.hasDelivery).toBe(true);
        expect(files?.pathSearch).toBeUndefined();
        expect(files?.offerProbe('macos-search')).toBeUndefined();
        expect(files?.canUseTool('os.files.inspect')).toBe(true);
      }
      const canSearchPaths = vi.fn(async () => true);
      const source = localProjectContextSource({
        canSearchPaths,
        sessionFolder: async () => null,
        files: { target: vi.fn().mockRejectedValue(new Error('project_session_required')) },
        projects: { get: vi.fn() },
        materials: { list: vi.fn() }
      });
      const result = await source({ tenantId: 'tenant', userId: 'user' }, 'session');
      expect(result).toMatchObject({
        projectId: null,
        instructions: expect.not.stringContaining('local.paths.search')
      });
      expect(canSearchPaths).not.toHaveBeenCalled();
    } finally {
      await composition.dispose();
      await context.fiber.dispose();
    }
  }
);
