import { describe, expect, it } from 'vitest';
import type { OfficeHost } from '@keeco/plugins/documents';
import type { createPool } from '@keeco/storage';
import { assembleOffice } from '../apps/api/src/composition/web/office-assembly.js';
import type { DocumentHostAttachments } from '../apps/api/src/document-attachments.js';
import type { MonitorService } from '@keeco/monitor';
import type { PluginOperationExecutor } from '../apps/api/src/plugin-execution.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const run = async () => ({ rows: [] });
  return {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
}

function harness(overrides: { document: boolean; pool?: Pool | null; controls?: boolean }) {
  const mounted: Array<{ name: string }> = [];
  const registrations: string[] = [];
  const executors: PluginOperationExecutor[] = [];
  const context: Record<string, unknown> = {};
  const liveOfficeHost = { released: false };
  const runtime = {
    composition: {
      mount: async (entry: { name: string }) => {
        mounted.push(entry);
        context.office = liveOfficeHost;
        return { dispose: async () => {} };
      }
    },
    context
  } as unknown as PlatformRuntime;
  let propagationCalls = 0;
  const documentStore = { marker: 'document-store' };
  const assemble = () =>
    assembleOffice({
      pool: overrides.pool ?? null,
      runtime,
      monitor: { record: () => {} } as unknown as MonitorService,
      documentStore: overrides.document ? (documentStore as never) : null,
      documentAttachments: overrides.document ? ({} as unknown as DocumentHostAttachments) : null,
      skills: null,
      artifacts: null,
      runtimePluginControls: overrides.controls
        ? ({
            registration: (key: string, entry: unknown) => {
              registrations.push(key);
              return entry;
            }
          } as never)
        : null,
      localTrustedExecutors: executors,
      officeVersionPropagation: () => {
        propagationCalls += 1;
        return null;
      }
    });
  return {
    assemble,
    mounted,
    registrations,
    executors,
    documentStore,
    liveOfficeHost,
    propagationCalls: () => propagationCalls
  };
}

describe('assembleOffice', () => {
  it('stays unmounted without the document plane', async () => {
    const h = harness({ document: false });
    const assembly = await h.assemble();
    expect(assembly).toEqual({
      officePluginOptions: null,
      officeRuntime: null,
      officeFiber: null,
      officeHost: null
    });
    expect(h.mounted).toEqual([]);
    expect(h.executors).toEqual([]);
  });

  it('mounts the office plugin and binds the executor when documents exist', async () => {
    const h = harness({ document: true });
    const assembly = await h.assemble();
    expect(h.mounted.map((entry) => entry.name)).toEqual(['@keeco/plugins/documents']);
    expect(h.registrations).toEqual([]);
    expect(assembly.officePluginOptions?.store).toBe(h.documentStore);
    expect(assembly.officeFiber).not.toBeNull();
    expect(assembly.officeRuntime).not.toBeNull();
    expect(h.executors).toHaveLength(1);
    expect(assembly.officeHost).not.toBeNull();
    expect((assembly.officeHost as OfficeHost).released).toBe(false);
    expect(h.propagationCalls()).toBe(0);
  });

  it('registers through runtime controls and keeps version propagation lazy with a pool', async () => {
    const h = harness({ document: true, pool: fakePool(), controls: true });
    const assembly = await h.assemble();
    expect(h.registrations).toEqual(['keeco.office']);
    expect(assembly.officePluginOptions?.installationAuthorizer).toBeDefined();
    expect(assembly.officeRuntime).not.toBeNull();
    expect(h.propagationCalls()).toBe(0);
  });
});
