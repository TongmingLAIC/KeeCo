import { registerRuntimePluginGovernance } from '../apps/api/src/runtime-plugin-governance.js';
import { nativeHostServices } from '../apps/api/src/cordis-native-services.js';
import { createPluginTarget, type InvocationContext } from '@keeco/agent-runtime';
import { loadConfig } from '@keeco/config';
import type { ExecutionCommand } from '@keeco/contracts';
import { assetI18nSchema, legacyPluginDisplaySchema } from '@keeco/contracts';
import { createInstallationLifecycleSurface } from '@keeco/execution-plane';
import {
  PluginPlatformService,
  archiveFromEntries,
  createSessionPersistencePlugin
} from '@keeco/plugin-platform';
import { createPool, postgresEngine } from '@keeco/storage';
import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAgentPluginRoutes } from '../apps/api/src/agent-plugins.js';
import { bundledPluginCatalog } from '../apps/api/src/bundled-plugin-catalog.js';
import { nativeExecutorResolver } from '../apps/api/src/cordis-native-executor.js';
import {
  CordisNativeCatalog,
  cordisPluginAuthority,
  nativeTextExecutor
} from '../apps/api/src/cordis-native-text.js';
import {
  cordisDisplayDocument,
  cordisPluginCatalog
} from '../apps/api/src/cordis-plugin-catalog.js';
import { withSessionExecutions } from '../apps/api/src/cordis-plugin-views.js';
import {
  resolveSealedSessionModule,
  resolveSessionPluginComposition,
  resolveSessionPlugins
} from '../apps/api/src/cordis-session-binding.js';
import {
  textPackageFiles,
  textPackageRegistration
} from '@keeco/plugins/composition/bindings/native.normalization';
import { createPlatformRuntime } from '../apps/api/src/runtime.js';
import { registerSessionPluginRoutes } from '../apps/api/src/session-plugins.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { approvePluginFixture } from './helpers/plugin-trust-fixture.js';

const suite = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

suite('Cordis-only plugin inventory (real Fibers, sealed content and PG)', () => {
  async function setup(withSessionExport = false) {
    const config = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!config.database) throw new Error('Test database required');
    const schema = `cordis_catalog_${randomBytes(8).toString('hex')}`;
    const connection = new URL(config.database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const database = { ...config.database, schema, connectionString: connection.toString() };
    const pool = createPool(database, () => {});
    cleanup.push(async () => {
      await dropTestSchema(pool, schema);
      await pool.end();
    });
    await migrateTestSchema(pool, schema);
    const root = await mkdtemp(join(tmpdir(), 'keeco-cordis-catalog-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const runtime = await createPlatformRuntime(100);
    cleanup.push(() => runtime.close());
    runtime.harness.useInstallationServices(async (request) =>
      nativeHostServices(request, 'local', () => null)
    );
    runtime.harness.useSessionPersistence(
      createSessionPersistencePlugin({
        engine: postgresEngine(pool, { detached: true }),
        ownership: 'mapping-lease'
      })
    );
    const lifecycle = createInstallationLifecycleSurface({
      pool,
      bootstrap: runtime.harness,
      role: 'api',
      packageStoreRoot: root
    });
    const platform = new PluginPlatformService(lifecycle.store);
    cleanup.push(() => platform.close());
    const files = withSessionExport
      ? [
          ...textPackageFiles.map((file) =>
            file.path === 'index.js' ? { ...file, path: 'tool.js' } : file
          ),
          {
            path: 'index.js',
            bytes: Buffer.from(
              "import tool from './tool.js'; export default { ...tool, session: { plugin: { name: 'session-text', inject: ['tools'], apply() {} } } };"
            )
          }
        ]
      : textPackageFiles;
    const content = await lifecycle.service.installPackageContent(
      { name: '@keeco/text-tools', version: '1.0.0', trust: 'trusted' },
      archiveFromEntries(files)
    );
    const pkg = await platform.registerPackage({
      ...textPackageRegistration,
      digest: 'sha256:' + content.contentDigest,
      tenantId: 'local',
      dependencies: []
    });
    await lifecycle.store.sealContentDigest('local', pkg.id, content.contentDigest);
    await approvePluginFixture(pool, 'local', pkg.id);
    const installation = (
      await platform.install({
        tenantId: 'local',
        packageId: pkg.id,
        scopeKind: 'tenant',
        idempotencyKey: 'text'
      })
    ).installation;
    await lifecycle.service.enable({
      tenantId: 'local',
      installationId: installation.id,
      expectedControlVersion: 1,
      idempotencyKey: 'enable'
    });
    // A protocol package and a metadata-only entry are not Cordis modules.
    for (const [key, manifest] of [
      ['plain-mcp', { mcpServers: { remote: { url: 'https://example.invalid' } } }],
      ['metadata-only', { entries: [{ id: 'fake', name: 'not-code' }] }]
    ] as const) {
      const other = await platform.registerPackage({
        tenantId: 'local',
        sourceNamespace: 'protocol-fixture',
        packageKey: key,
        version: '1.0.0',
        digest: `sha256:${randomBytes(32).toString('hex')}`,
        kind: 'tool',
        trust: 'trusted',
        manifest
      });
      await platform.install({
        tenantId: 'local',
        packageId: other.id,
        scopeKind: 'tenant',
        idempotencyKey: key
      });
    }
    const catalog = (tenantId = 'local') =>
      cordisPluginCatalog({
        tenantId,
        processTenantId: 'local',
        bootstrap: runtime.harness,
        platform: bundledPluginCatalog(runtime.composition.snapshot()),
        store: lifecycle.store,
        pool
      });
    return { pool, database, root, runtime, lifecycle, installation, catalog };
  }

  it.each([false, true])(
    'follows the effective installation without expanding operations (session export: %s)',
    async (withSessionExport) => {
      const s = await setup(withSessionExport);
      const options = { pool: s.pool, lifecycle: s.lifecycle, bootstrap: s.runtime.harness };
      const targets = [createPluginTarget([], undefined, [nativeExecutorResolver(options)])];
      const catalog = new CordisNativeCatalog(options, null);
      const readCatalog = async (actor: { tenantId: string; userId: string }) =>
        withSessionExecutions(
          await s.catalog(actor.tenantId),
          await catalog.listPlugins(
            { ...actor, workspaceIds: ['default'], includeAllScopes: false },
            200
          ),
          []
        );
      const principal = {
        tenantId: 'local',
        workspaceId: 'default',
        subject: { kind: 'user' as const, id: 'reader' },
        source: 'http-session' as const,
        delegatedBy: null
      };
      const before = (await s.lifecycle.store.findInstallation('local', s.installation.id))!;
      const selection = {
        installationId: before.id,
        controlVersion: before.effectiveVersion ?? before.controlVersion,
        operations: ['text.normalize']
      };
      const assembly = await resolveSessionPluginComposition(
        options,
        targets,
        principal,
        [selection],
        readCatalog,
        s.runtime.composition
      );
      expect(assembly.tools).toHaveLength(1);
      expect(assembly.tools[0]).toMatchObject({
        plugin: { installationId: before.id },
        operations: ['text.normalize']
      });
      if (withSessionExport) {
        expect(assembly.composition).toHaveLength(1);
        const sealed = assembly.composition[0]!;
        expect(sealed.native?.installationId).toBe(before.id);
        expect(sealed.entry).not.toHaveProperty('config');
        const registered = await resolveSealedSessionModule(sealed, s.runtime.composition, options);
        expect(registered.plugin.name).toBe('session-text');
        expect(registered.id).toBe(sealed.entry.id);
        expect(registered.plugin.inject).toEqual(['tools']);
      } else {
        expect(assembly.composition).toEqual([]);
      }
      const original = await resolveSessionPlugins(
        options,
        targets,
        principal,
        [selection],
        readCatalog
      );
      await s.lifecycle.service.configure({
        tenantId: 'local',
        installationId: before.id,
        expectedControlVersion: before.controlVersion,
        idempotencyKey: 'session-update',
        configurationAsset: '- id: keeco-text-tools\n  config:\n    casing: upper\n'
      });
      const current = (await s.lifecycle.store.findInstallation('local', before.id))!;
      const updated = await resolveSessionPlugins(
        options,
        targets,
        principal,
        [selection],
        readCatalog
      );
      expect(updated[0]?.plugin?.installationControlVersion).toBe(current.effectiveVersion);
      expect(updated[0]?.publicationId).not.toBe(original[0]?.publicationId);
      expect(updated[0]?.operations).toEqual(['text.normalize']);
      expect(original[0]?.plugin?.installationControlVersion).toBe(selection.controlVersion);
      await expect(
        resolveSessionPlugins(options, targets, principal, [
          { ...selection, operations: ['removed.operation'] }
        ])
      ).rejects.toThrow('原生插件或所选操作不可用。');
      await expect(
        resolveSessionPlugins(options, targets, { ...principal, tenantId: 'other' }, [selection])
      ).rejects.toThrow('原生插件或所选操作不可用。');
      await s.lifecycle.service.disable({
        tenantId: 'local',
        installationId: before.id,
        expectedControlVersion: current.controlVersion,
        idempotencyKey: 'session-disable'
      });
      await expect(resolveSessionPlugins(options, targets, principal, [selection])).rejects.toThrow(
        '原生插件或所选操作不可用。'
      );
    }
  );

  it('governs sealed entries within the selected enterprise and preserves unknown configuration', async () => {
    const s = await setup();
    const app = Fastify();
    cleanup.push(() => app.close());
    let manage = false;
    registerRuntimePluginGovernance(app, {
      pool: s.pool,
      snapshot: s.runtime.composition.snapshot,
      documents: (tenantId) =>
        cordisPluginCatalog({
          tenantId,
          processTenantId: 'local',
          bootstrap: s.runtime.harness,
          platform: [],
          store: s.lifecycle.store,
          pool: s.pool
        }),
      runtime: { pool: s.pool, bootstrap: s.runtime.harness, lifecycle: s.lifecycle },
      actor: async () => ({ tenantId: 'local', userId: 'operator', canManage: manage })
    });
    const path = '/api/v1/runtime-plugins/governance';
    const url = path + '?tenantId=local';
    expect((await app.inject(path + '?tenantId=other')).statusCode).toBe(403);
    const list = await app.inject(url);
    expect(list.statusCode).toBe(200);
    const rows = list.json().entries;
    const key = 'native/' + s.installation.id + '/keeco-text-tools';
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key, status: '已加载', manageable: false }),
        expect.objectContaining({
          key: 'profile/keeco-office',
          icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/)
        })
      ])
    );
    expect(JSON.stringify(rows)).not.toMatch(/plain-mcp|metadata-only/);
    const detailUrl = path + '/detail?tenantId=local&key=' + encodeURIComponent(key);
    await s.lifecycle.service.gate.recordCleanupTask({
      tenantId: 'local',
      installationId: s.installation.id,
      ownerId: 'prior-owner',
      resourceKey: 'prior-resource',
      stage: 'release',
      lastError: 'awaiting release'
    });
    expect((await app.inject(detailUrl)).json().entry).toMatchObject({
      status: '已加载',
      situation: '正常运行',
      note: '仍有资源待释放'
    });
    await s.lifecycle.service.gate.completeCleanupTask('prior-resource', 'prior-owner');
    const initial = (await app.inject(detailUrl)).json();
    const command = {
      key,
      action: 'configure',
      expectedControlVersion: initial.entry.controlVersion,
      values: { form: 'NFKC', casing: 'lower' }
    };
    const post = (payload: unknown, token = 'governance-edit') =>
      app.inject({
        method: 'POST',
        url,
        headers: { 'idempotency-key': token },
        payload: payload as Record<string, unknown>
      });
    expect((await post(command)).statusCode).toBe(403);
    manage = true;
    expect(
      (
        await post({
          ...command,
          key: rows.find((r: { enterprise: boolean }) => !r.enterprise).key
        })
      ).statusCode
    ).toBe(403);
    expect((await post({ ...command, values: { casing: 'upper' } })).statusCode).toBe(400);
    expect((await post(command)).statusCode).toBe(200);
    const updated = (await app.inject(detailUrl)).json();
    expect(updated.history[0]).toMatchObject({ kind: 'configure', actor: 'operator' });
    expect(updated.configuration).toMatchObject({
      desired: command.values,
      effective: command.values,
      matchesEffective: true
    });
    expect((await post(command, 'stale')).statusCode).toBe(409);
    const hidden = 'this-field-must-not-be-exposed';
    await s.lifecycle.service.configure({
      installationId: s.installation.id,
      tenantId: 'local',
      expectedControlVersion: updated.entry.controlVersion,
      idempotencyKey: 'unrecognized-field',
      configurationAsset: '- id: keeco-text-tools\n  config:\n    extra: ' + hidden
    });
    const unsupported = await app.inject(detailUrl);
    expect(unsupported.json().configuration.desired).toBeNull();
    expect(unsupported.body).not.toContain(hidden);
    expect(
      (
        await post(
          { ...command, expectedControlVersion: unsupported.json().entry.controlVersion },
          'overwrite'
        )
      ).statusCode
    ).toBe(400);
  });

  it('lists actual core plugins and native entries; excludes protocol packages and metadata-only rows', async () => {
    const s = await setup();
    const documents = await s.catalog();
    expect(documents.some((d) => d.product.packageKey === 'harness.core.llm')).toBe(true);
    expect(documents.some((d) => d.product.packageKey === 'harness.core.tools')).toBe(true);
    expect(documents.some((d) => d.product.packageKey === 'harness.core.loader')).toBe(true);
    expect(documents.some((d) => d.product.packageKey === 'harness.core.sessionPersistence')).toBe(
      true
    );
    expect(documents.find((d) => d.product.packageKey === 'text-tools')?.context.health).toBe(
      'available'
    );
    expect(documents.every((d) => d.product.contracts.includes('cordis.service'))).toBe(true);
    expect(
      documents.some((d) => ['plain-mcp', 'metadata-only'].includes(d.product.packageKey))
    ).toBe(false);
    for (const document of documents) {
      const display = cordisDisplayDocument(document);
      expect(display.schemaVersion).toBe('keeco.plugin.display/v4');
      const { i18n, references, ...product } = display.product;
      if (i18n) expect(assetI18nSchema.parse(i18n)).toEqual(i18n);
      if (references) expect(references).toEqual(document.product.references);
      const core = { ...display, schemaVersion: 'tlaic.plugin.display/v1', product };
      expect(legacyPluginDisplaySchema.parse(core)).toEqual(core);
    }
    const foreign = await s.catalog('other');
    expect(foreign).toHaveLength(s.runtime.composition.snapshot().length);
    expect(
      foreign.some(
        (d) =>
          d.product.packageKey.startsWith('harness.core.') || d.product.packageKey === 'text-tools'
      )
    ).toBe(false);
    expect(JSON.stringify(foreign)).not.toContain(s.installation.id);
    expect(JSON.stringify(documents)).not.toContain(s.root);
  });

  it('does not mistake stale durable active associations for loaded Cordis Fibers', async () => {
    const s = await setup();
    await s.runtime.harness.close();
    expect(
      (
        await s.pool.query(
          "SELECT 1 FROM plugin_instance_associations WHERE installation_id=$1 AND state='active'",
          [s.installation.id]
        )
      ).rowCount
    ).toBe(1);
    const documents = await s.catalog();
    expect(documents.find((d) => d.product.packageKey === 'text-tools')?.context.health).toBe(
      'unavailable'
    );
    expect(documents.some((d) => d.product.packageKey.startsWith('harness.core.'))).toBe(false);
  });
  it('connects session and Agent reads to the native owner', async () => {
    const s = await setup();
    const app = Fastify();
    cleanup.push(() => app.close());
    const nativeOptions = { pool: s.pool, lifecycle: s.lifecycle, bootstrap: s.runtime.harness };
    const catalog = new CordisNativeCatalog(nativeOptions, null);
    const options = {
      pool: s.pool,
      cordis: () => s.catalog(),
      resolveActor: () => ({ tenantId: 'local', userId: 'reader', admin: false }),
      authorize: async () => true
    };
    registerSessionPluginRoutes(app, { ...options, workspaceId: 'default', catalog });
    registerAgentPluginRoutes(app, { ...options, catalog });
    const session = await app.inject({ url: '/api/runtime/v1/collaboration-plugins' });
    expect(session.statusCode, session.body).toBe(200);
    expect(
      session.json().items.find((item: { pluginKey: string }) => item.pluginKey === 'text-tools')
    ).toMatchObject({
      installationHandle: s.installation.id,
      selectable: true,
      abilities: [{ id: 'text.normalize' }]
    });
    const agent = await app.inject({ url: '/api/v1/plugins' });
    expect(agent.statusCode, agent.body).toBe(200);
    expect(
      agent.json().data.find((item: { pluginKey: string }) => item.pluginKey === 'text-tools')
    ).toMatchObject({ installationHandle: s.installation.id, selectable: true });
    expect(
      agent.json().data.filter((item: { selectable: boolean }) => item.selectable)
    ).toHaveLength(1);
  });

  it('binds and invokes real native Cordis bytes through the governed plugin target, refuses stale publications and releases leases', async () => {
    const s = await setup();
    const options = { pool: s.pool, lifecycle: s.lifecycle, bootstrap: s.runtime.harness };
    const catalog = new CordisNativeCatalog(options, null);
    const actor = { tenantId: 'local', userId: 'reader' };
    const view = (
      await catalog.listPlugins({ ...actor, workspaceIds: [], includeAllScopes: false }, 0)
    )[0]!;
    const selection = {
      installationHandle: view.installationHandle,
      projectionDigest: view.projectionDigest,
      componentKey: view.componentKey,
      definitionRevisionDigest: view.definitionRevisionDigest
    };
    const source = await catalog.resolvePackageProviderSource(actor, selection);
    expect(source.providerKind).toBe('package');
    const pkg = (await s.lifecycle.store.findPackage('local', s.installation.packageId))!;
    const generation = s.runtime.harness.installationGeneration(s.installation.id)!;
    const installation = (await s.lifecycle.store.findInstallation('local', s.installation.id))!;
    const authority = cordisPluginAuthority(new PluginPlatformService(s.lifecycle.store), options);
    expect(
      (await authority.listInstallations('local')).find((item) => item.id === installation.id)
        ?.observedState
    ).toBe('active');
    // No write to the legacy observed state masquerades as Host ownership.
    expect(installation.observedState).not.toBe('active');
    const binding = {
      subjectHandle: 'candidate',
      subjectDigest: 'sha256:' + 'a'.repeat(64),
      bindingSlot: 'text',
      installationHandle: installation.id,
      projectionDigest: view.projectionDigest,
      policyReceiptDigest: view.policyReceiptDigest,
      componentKey: view.componentKey,
      descriptorDigest: view.interfaceSchemaDigest,
      endpoint: source.endpoint,
      pluginKey: view.pluginKey,
      providerRevisionHandle: 'provider',
      providerRevisionDigest: 'sha256:' + 'b'.repeat(64),
      allowedOperations: ['text.normalize'],
      protocol: source.protocol
    };
    await catalog.bindPlugin(actor, binding);
    const target = createPluginTarget([nativeTextExecutor(options)]);
    const invocation: InvocationContext = {
      runId: 'native-run',
      callId: 'native-call',
      attemptId: 'native-attempt',
      generation: 1,
      bindingDigest: 'sha256:' + 'c'.repeat(64),
      principal: {
        tenantId: 'local',
        workspaceId: 'default',
        subjectId: actor.userId,
        subjectKind: 'user',
        source: 'http-session'
      },
      modelIdentifier: null,
      modelCatalogId: null,
      modelSemanticDigest: null,
      agentReleaseId: null,
      tool: {
        capability: 'plugin.text-tools',
        capabilityVersion: '1.0.0',
        operations: ['text.normalize'],
        publicationId: generation.publicationId,
        plugin: {
          installationId: installation.id,
          installationControlVersion: installation.controlVersion,
          packageKey: pkg.packageKey,
          packageVersion: pkg.version,
          packageDigest: pkg.digest
        }
      }
    };
    const command: ExecutionCommand = {
      callId: invocation.callId,
      attemptId: invocation.attemptId,
      leaseGeneration: 1,
      capabilityId: 'plugin.text-tools',
      capabilityVersion: '1.0.0',
      input: { operation: 'text.normalize', text: '  ＨＥＬＬＯ   world ', invocation },
      idempotencyKey: 'native-call',
      deadlineMs: 10000,
      authorization: {
        tenantId: 'local',
        workspaceId: 'default',
        subject: actor.userId,
        grants: ['plugin.invoke']
      },
      target: { id: 'plugin-platform', kind: 'local-trusted' }
    };
    const receipt = await target.execute(command);
    expect(receipt, JSON.stringify(receipt)).toMatchObject({
      outcome: 'succeeded',
      output: { text: 'HELLO world' }
    });
    expect(generation.snapshot(false).inFlight).toBe(0);
    await s.lifecycle.service.configure({
      tenantId: 'local',
      installationId: installation.id,
      expectedControlVersion: installation.controlVersion,
      idempotencyKey: 'native-change',
      configurationAsset: '- id: keeco-text-tools\n  config:\n    casing: upper\n'
    });
    await expect(catalog.resolvePackageProviderSource(actor, selection)).rejects.toMatchObject({
      code: 'plugin_provider_conflict'
    });
    expect((await target.execute(command)).outcome).toBe('failed');
    const next = s.runtime.harness.installationGeneration(installation.id)!;
    const currentInstallation = (await s.lifecycle.store.findInstallation(
      'local',
      installation.id
    ))!;
    expect(
      await target.execute({
        ...command,
        input: {
          ...command.input,
          invocation: {
            ...invocation,
            tool: {
              ...invocation.tool!,
              publicationId: next.publicationId,
              plugin: {
                ...invocation.tool!.plugin!,
                installationControlVersion: currentInstallation.controlVersion
              }
            }
          }
        }
      })
    ).toMatchObject({ outcome: 'succeeded', output: { text: 'HELLO WORLD' } });
    await s.runtime.harness.close();
    expect(
      await catalog.listPlugins({ ...actor, workspaceIds: [], includeAllScopes: false }, 0)
    ).toEqual([]);
    expect(
      (await authority.listInstallations('local')).find((item) => item.id === installation.id)
        ?.observedState
    ).toBe('installed');
    expect((await target.execute(command)).outcome).toBe('failed');
    expect(
      await catalog.listPlugins(
        { tenantId: 'other', userId: 'reader', workspaceIds: [], includeAllScopes: false },
        0
      )
    ).toEqual([]);
  });
});
