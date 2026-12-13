import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { postgresEngine } from '@keeco/storage';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import {
  InMemoryImportStore,
  SqlImportStore,
  inspectImport,
  manifestDigest,
  type ImportManifest,
  type ImportReport,
  type ImportStore
} from '@keeco/imports';
import {
  AgentRunService,
  EchoModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import { buildApp } from '../apps/api/src/app.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/**
 * Narrows the round-20 submit union — these suites proceed on the run the
 * ledger accepted, so a refusal fails the test with its reason instead of a
 * TypeError on a missing property.
 */
const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

const T0 = new Date('2026-09-17T00:00:00Z');

/** Insist on a successful inspection so TypeScript narrows the result union. */
function mustInspect(input: Parameters<typeof inspectImport>[0]): {
  manifest: ImportManifest;
  report: ImportReport;
} {
  const inspected = inspectImport(input);
  if ('error' in inspected) throw new Error(`unexpected inspection failure: ${inspected.error}`);
  return inspected;
}

describe('static import inspection', () => {
  it('records valid manifests as importable but never executable', () => {
    const { report } = mustInspect({
      source: 'dsh',
      name: 'memory-tools',
      version: '1.2.0',
      declaresCapabilities: [{ id: 'dsh.memory.search', version: '1.0.0', sideEffect: 'none' }]
    });
    expect(report.verdict).toBe('importable');
    expect(report.executable).toBe(false);
    expect(report.capabilities[0]).toMatchObject({ accepted: true, sideEffect: 'none' });
    expect(report.summary).toContain('isolated host');
  });

  it('drops malformed or duplicate capability declarations as partial / rejected', () => {
    const partial = mustInspect({
      source: 'skill',
      name: 'mixed',
      version: '0.1.0',
      declaresCapabilities: [
        { id: 'skill.ok.fetch', version: '1.0.0', sideEffect: 'idempotent' },
        { id: 'BadId', version: '1.0.0', sideEffect: 'none' }
      ]
    }).report;
    expect(partial.verdict).toBe('partial');
    expect(partial.capabilities.find((c) => c.id === 'BadId')?.accepted).toBe(false);

    const rejected = mustInspect({
      source: 'mcp',
      name: 'broken',
      version: '2.0.0',
      declaresCapabilities: [{ id: 'nope', version: '1', sideEffect: 'none' }]
    }).report;
    expect(rejected.verdict).toBe('rejected');
    expect(rejected.capabilities.every((c) => !c.accepted)).toBe(true);

    const duplicated = mustInspect({
      source: 'dsh',
      name: 'twin',
      version: '1.0.0',
      declaresCapabilities: [
        { id: 'dsh.twin.a', version: '1.0.0', sideEffect: 'none' },
        { id: 'dsh.twin.a', version: '1.0.0', sideEffect: 'none' }
      ]
    }).report;
    expect(duplicated.verdict).toBe('partial');
    expect(duplicated.capabilities.filter((c) => c.accepted)).toHaveLength(1);
  });

  it('rejects schema violations and unsafe entry paths outright', () => {
    expect('error' in inspectImport({ source: 'unknown-kind', name: 'x', version: '1.0.0' })).toBe(
      true
    );
    expect('error' in inspectImport({ source: 'dsh', name: 'x', version: 'not-semver' })).toBe(
      true
    );
    expect(
      'error' in
        inspectImport({ source: 'dsh', name: 'x', version: '1.0.0', entry: '../escape.js' })
    ).toBe(true);
    expect(
      'error' in inspectImport({ source: 'dsh', name: 'x', version: '1.0.0', entry: '/abs.js' })
    ).toBe(true);
  });

  it('digests manifests deterministically', () => {
    const manifest: ImportManifest = {
      source: 'dsh',
      name: 'n',
      version: '1.0.0',
      declaresCapabilities: []
    };
    expect(manifestDigest(manifest)).toBe(manifestDigest(manifest));
    expect(manifestDigest(manifest)).not.toBe(manifestDigest({ ...manifest, version: '1.0.1' }));
  });
});

interface StoreHandle {
  store: ImportStore;
}

function importStoreContract(name: string, make: () => Promise<StoreHandle>, enabled = true) {
  (enabled ? describe : describe.skip)(`${name} import store contract`, () => {
    it('upserts by identity, lists per source and fetches by id or key', async () => {
      const handle = await make();
      const manifest: ImportManifest = {
        source: 'dsh',
        name: 'memory-tools',
        version: '1.2.0',
        declaresCapabilities: [{ id: 'dsh.memory.search', version: '1.0.0', sideEffect: 'none' }]
      };
      const first = await handle.store.save({
        manifest,
        digest: 'digest-a',
        report: mustInspect(manifest).report,
        now: T0
      });
      expect(first.status).toBe('importable');
      const reInspected = mustInspect({
        ...manifest,
        declaresCapabilities: [
          { id: 'dsh.memory.search', version: '1.0.0', sideEffect: 'none' },
          { id: 'bad', version: '1.0.0', sideEffect: 'none' }
        ]
      });
      const updated = await handle.store.save({
        manifest: reInspected.manifest,
        digest: 'digest-b',
        report: reInspected.report,
        now: new Date(T0.getTime() + 1000)
      });
      expect(updated.id).toBe(first.id);
      expect(updated.status).toBe('partial');
      const listed = await handle.store.list({ limit: 10 });
      expect(listed).toHaveLength(1);
      expect((await handle.store.list({ limit: 10, source: 'skill' })).length).toBe(0);
      expect((await handle.store.get({ id: first.id }))?.status).toBe('partial');
      expect(
        (await handle.store.get({ source: 'dsh', name: 'memory-tools', version: '1.2.0' }))?.id
      ).toBe(first.id);
      expect(await handle.store.get({ id: 'imp_missing0000000000000000' })).toBeNull();
    });
  });
}

importStoreContract('in-memory', async () => ({ store: new InMemoryImportStore() }));

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
importStoreContract(
  'PostgreSQL',
  async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(config.database, cleanup);
    return { store: new SqlImportStore(postgresEngine(pool, { detached: true })) };
  },
  existsSync(databaseConfig)
);

describe('import API and the untrusted execution boundary', () => {
  const config = () => configSchema.parse({ logging: { level: 'silent' } });

  it('inspects, records and lists imports over HTTP', async () => {
    const { app, monitor } = await buildApp(config());
    cleanup.push(() => app.close());
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/imports',
      payload: {
        source: 'dsh',
        name: 'memory-tools',
        version: '1.3.0',
        declaresCapabilities: [{ id: 'dsh.memory.search', version: '1.0.0', sideEffect: 'none' }]
      }
    });
    expect(created.statusCode).toBe(200);
    const record = created.json() as {
      importId: string;
      status: string;
      report: { executable: false };
    };
    expect(record.status).toBe('importable');
    expect(record.report.executable).toBe(false);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/imports',
      payload: { source: 'dsh', name: 'x', version: '1.0' }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_MANIFEST');
    const listed = await app.inject({ url: '/api/v1/imports?source=dsh' });
    expect((listed.json() as { imports: unknown[] }).imports).toHaveLength(1);
    const fetched = await app.inject({ url: `/api/v1/imports/${record.importId}` });
    expect((fetched.json() as { importId: string }).importId).toBe(record.importId);
    const missing = await app.inject({ url: '/api/v1/imports/imp_missing0000000000000000' });
    expect(missing.statusCode).toBe(404);
    expect(monitor.snapshot().events.some((event) => event.name === 'import.inspected')).toBe(true);
  });

  it('never executes imported capabilities: dispatch refuses with no_execution_target', async () => {
    // The import pipeline records the declaration…
    const imports = new InMemoryImportStore();
    const manifest: ImportManifest = {
      source: 'dsh',
      name: 'memory-tools',
      version: '1.4.0',
      declaresCapabilities: [{ id: 'dsh.memory.search', version: '1.0.0', sideEffect: 'none' }]
    };
    await imports.save({
      manifest,
      digest: manifestDigest(manifest),
      report: mustInspect(manifest).report,
      now: T0
    });
    // …but inspection never registers executable code anywhere: a run asking
    // for the imported capability is refused at dispatch and recorded as fact.
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), builtinTestCapabilities())],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' }
    });
    const submitted = await service.submit({
      idempotencyKey: 'boundary-0001',
      prompt: 'please [use-tool] look this up',
      tools: ['dsh.memory.search'],
      approvalMode: 'full_access'
    });
    await service.dispatchAll();
    const run = await store.getRun(runOf(submitted).id);
    expect(run?.status).toBe('succeeded');
    // The refusal is visible in the final answer as a recorded fact.
    expect(run?.output).toContain('tool failed: no_execution_target');
    const calls = await store.listCalls(run!.id);
    const imported = calls.find((call) => call.capabilityId === 'dsh.memory.search');
    expect(imported?.status).toBe('failed');
    expect(imported?.error?.code).toBe('no_execution_target');
    expect(imported?.sideEffect).toBe('external-unknown');
  });

  it('still refuses when a scripted model keeps requesting the unregistered capability', async () => {
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([
            {
              content: null,
              toolCalls: [{ id: 'tc1', name: 'skill.unregistered.capability', arguments: '{}' }]
            },
            { content: 'after refusal', toolCalls: [] }
          ]),
          builtinTestCapabilities()
        )
      ],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' }
    });
    const submitted = await service.submit({
      idempotencyKey: 'boundary-0002',
      prompt: 'x',
      tools: ['skill.unregistered.capability'],
      approvalMode: 'full_access'
    });
    await service.dispatchAll();
    const run = await store.getRun(runOf(submitted).id);
    expect(run?.status).toBe('succeeded');
    expect(run?.output).toBe('after refusal');
    const calls = await store.listCalls(runOf(submitted).id);
    expect(calls.find((call) => call.kind === 'model')?.status).toBe('succeeded');
    expect(
      calls.find((call) => call.capabilityId === 'skill.unregistered.capability')?.error?.code
    ).toBe('no_execution_target');
  });
});
