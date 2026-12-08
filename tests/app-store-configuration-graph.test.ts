import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import type { AppStoreManifest, AppStoreOwner } from '@keeco/contracts';
import {
  AppStoreError,
  AppStoreManagementService,
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  registerPluginResourceRoutes,
  type PluginResourceRequestPrincipal
} from '../apps/api/dist/plugin-resources.js';
import { isolatedAppStorePg } from './helpers/app-store-pg.js';
import { testHost, testReceipt, testScope } from './helpers/app-store-preparation.js';

// Real stores and HTTP protocol only; no model or external service is invoked.
for (const backend of ['sqlite', 'pg'] as const) {
  describe(`configuration declarations (${backend})`, () => {
    let catalog: AppStoreCatalog, store: AppStoreInstallations, service: AppStoreManagementService;
    let close: () => Promise<void>, app: FastifyInstance;
    let counts: () => Promise<unknown>;
    let principal: PluginResourceRequestPrincipal | null;
    let enterpriseAllowed: boolean;
    const owner: AppStoreOwner = { kind: 'account', id: newEntityId() };
    const publisher: AppStoreOwner = { kind: 'account', id: newEntityId() };
    const source = vi.fn(async () => {});
    const secrets = vi.fn(async () => true);
    const supported = vi.fn(async () => {});
    beforeEach(async () => {
      const sql = `SELECT (SELECT COUNT(*) FROM plugin_resource_install_plans) AS plans,
        (SELECT COUNT(*) FROM plugin_resource_installations) AS installations,
        (SELECT COUNT(*) FROM plugin_resource_install_revisions) AS revisions,
        (SELECT COUNT(*) FROM plugin_resource_install_operations) AS operations`;
      if (backend === 'sqlite') {
        const dir = await mkdtemp(join(tmpdir(), 'store-config-graph-'));
        const db = await SqliteDatabase.open(join(dir, 'store.sqlite'));
        catalog = await openSqliteAppStoreCatalog(db);
        store = await openSqliteAppStoreInstallations(db);
        counts = async () => (await db.query(sql)).rows;
        close = async () => {
          await db.close();
          await rm(dir, { recursive: true, force: true });
        };
      } else {
        const fixture = await isolatedAppStorePg();
        ({ catalog, store } = fixture);
        counts = async () => (await fixture.pool.query(sql)).rows;
        close = () => fixture.close();
      }
      source.mockReset();
      secrets.mockReset();
      supported.mockReset();
      enterpriseAllowed = true;
      service = new AppStoreManagementService(catalog, store, {
        host: { resolve: async () => testHost, requireSupported: supported },
        source: { revalidate: source },
        secrets: { authorize: secrets },
        enterprise: { authorize: async () => enterpriseAllowed }
      });
      principal = { owner };
      app = Fastify();
      registerPluginResourceRoutes(app, {
        service,
        principal: () => principal,
        preparationTarget: async () => testHost
      });
    });
    afterEach(async () => {
      await app?.close();
      await close?.();
    });
    async function published(
      name: string,
      manifest: Partial<Extract<AppStoreManifest, { schemaVersion: 1 }>> = {},
      visibility: 'public' | 'owner' = 'public'
    ) {
      const item = await catalog.createItem(publisher, {
        name,
        kind: 'skill',
        summary: '',
        publisherName: 'Test',
        visibility
      });
      const version = await catalog.appendVersion(publisher, item.id, {
        label: '1',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        manifest: {
          schemaVersion: 1,
          hosts: ['desktop'],
          capabilities: [],
          permissions: [],
          ...manifest
        }
      });
      await catalog.publish(publisher, item.id, version.id, 0);
      return { item, version, itemId: item.id, versionId: version.id };
    }
    const input = (node: { itemId: string; versionId: string }) => ({
      itemId: node.itemId,
      versionId: node.versionId,
      host: 'desktop' as const
    });
    const dependency = (node: { itemId: string; versionId: string }) => ({
      itemId: node.itemId,
      versionId: node.versionId
    });
    async function chain() {
      const leaf = await published('Leaf', {
        configuration: [{ key: 'region', kind: 'string', required: true }]
      });
      const middle = await published('Middle', {
        dependencies: [dependency(leaf)],
        configuration: [{ key: 'credential', kind: 'secret-reference', required: true }]
      });
      const root = await published('Root', {
        dependencies: [dependency(middle)],
        configuration: [{ key: 'enabled', kind: 'boolean', required: true }]
      });
      return { root, middle, leaf };
    }
    async function post(body: object, query = '', origin = 'http://localhost') {
      return app.inject({
        method: 'POST',
        url: '/api/v1/plugin-resources/configuration-graph' + query,
        headers: { origin },
        payload: body
      });
    }
    it('returns the complete actual graph before required values exist, with no plans, settings or credential access', async () => {
      const { root, middle, leaf } = await chain();
      const before = await counts();
      const result = await service.configurationGraph(owner, input(root));
      expect(result).toEqual({
        ...input(root),
        installationId: null,
        graph: [root, middle, leaf].map(({ item, version }) => ({
          itemId: item.id,
          versionId: version.id,
          artifactDigest: version.artifactDigest,
          name: item.name,
          kind: item.kind,
          dependencies: version.manifest.dependencies ?? [],
          configuration: version.manifest.configuration ?? []
        }))
      });
      expect(await counts()).toEqual(before);
      expect(secrets).not.toHaveBeenCalled();
      expect(source).toHaveBeenCalledWith(owner, result.graph);
      expect(supported).toHaveBeenCalledWith(owner, input(root), testHost);
      expect(JSON.stringify(result)).not.toContain('settings');
      await expect(
        service.createPlan(owner, { ...input(root), versionPolicy: 'fixed', configuration: [] })
      ).rejects.toMatchObject({ code: 'app_store_configuration_invalid' });
      await expect(
        service.createPlan(owner, {
          ...input(root),
          versionPolicy: 'fixed',
          configuration: [{ itemId: root.itemId, values: { enabled: true } }]
        })
      ).rejects.toMatchObject({ code: 'app_store_configuration_invalid' });
      const plan = await service.createPlan(owner, {
        ...input(root),
        versionPolicy: 'fixed',
        configuration: [
          { itemId: root.itemId, values: { enabled: true } },
          { itemId: middle.itemId, values: { credential: { secretRef: newEntityId() } } },
          { itemId: leaf.itemId, values: { region: 'fixture' } }
        ]
      });
      expect(plan.graph).toHaveLength(3);
      expect(Object.keys(plan.graph[0]!).sort()).toEqual([
        'artifactDigest',
        'itemId',
        'manifest',
        'settings',
        'versionId'
      ]);
    });
    it('keeps selected resource arrays out of secret authorization and persists them in the original plan', async () => {
      const root = await published('Selected calendars', {
        configuration: [
          { key: 'calendarIds', kind: 'string-list', required: true },
          { key: 'credential', kind: 'secret-reference', required: true }
        ]
      });
      const secretRef = newEntityId();
      const selected = ['calendar-a', 'calendar-b'];
      const plan = await service.createPlan(owner, {
        ...input(root),
        versionPolicy: 'fixed',
        configuration: [
          { itemId: root.itemId, values: { calendarIds: selected, credential: { secretRef } } }
        ]
      });
      expect(secrets).toHaveBeenCalledWith(
        owner,
        [secretRef],
        [{ itemId: root.itemId, configurationKey: 'credential', secretRef }]
      );
      selected.push('unselected');
      expect((await store.getPlan(owner, plan.id))!.graph[0]!.settings.calendarIds).toEqual([
        'calendar-a',
        'calendar-b'
      ]);
      secrets.mockClear();
      const listOnly = await published('Only resource selection', {
        configuration: [{ key: 'calendarIds', kind: 'string-list', required: true }]
      });
      await service.createPlan(owner, {
        ...input(listOnly),
        versionPolicy: 'fixed',
        configuration: [{ itemId: listOnly.itemId, values: { calendarIds: [] } }]
      });
      expect(secrets).not.toHaveBeenCalled();
    });
    it('HTTP configuration selection preserves explicit new and exact instance identities and reports ambiguity', async () => {
      const root = await published('Multiple instances');
      const planInput = {
        ...input(root),
        installationId: null,
        versionPolicy: 'fixed' as const,
        configuration: []
      };
      const one = await store.commit(owner, (await service.createPlan(owner, planInput)).id, 'one');
      const two = await store.commit(owner, (await service.createPlan(owner, planInput)).id, 'two');
      const before = await counts();
      const ambiguous = await post(input(root));
      expect(ambiguous.statusCode).toBe(409);
      expect(ambiguous.json()).toEqual({ error: { code: 'app_store_installation_ambiguous' } });
      const fresh = await post({ ...input(root), installationId: null });
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json().installationId).toBeNull();
      const exact = await post({ ...input(root), installationId: two.installation.id });
      expect(exact.statusCode).toBe(200);
      expect(exact.json().installationId).toBe(two.installation.id);
      principal = { owner: { ...owner, id: newEntityId() } };
      expect((await post({ ...input(root), installationId: one.installation.id })).statusCode).toBe(
        404
      );
      expect(await counts()).toEqual(before);
    });
    it('denies the entire graph when a dependency is private, even with a public root', async () => {
      const hidden = await published(
        'Hidden fields',
        { configuration: [{ key: 'hidden', kind: 'string', required: true }] },
        'owner'
      );
      const root = await published('Root', { dependencies: [dependency(hidden)] });
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_not_found'
      });
      expect(source).not.toHaveBeenCalled();
    });
    it('revalidates current dependency revocation instead of treating a preview as authority', async () => {
      const leaf = await published('Leaf');
      const root = await published('Root', { dependencies: [dependency(leaf)] });
      await service.configurationGraph(owner, input(root));
      await catalog.revokeVersion(publisher, leaf.itemId, leaf.versionId, 1);
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_version_revoked'
      });
      await expect(
        service.createPlan(owner, { ...input(root), versionPolicy: 'fixed', configuration: [] })
      ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
    });
    it('rejects unsupported dependency hosts and conflicting dependency versions', async () => {
      const leaf = await published('Web only', { hosts: ['web'] });
      const root = await published('Root', { dependencies: [dependency(leaf)] });
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_host_unsupported'
      });
      const first = await published('Shared');
      const next = await catalog.appendVersion(publisher, first.itemId, {
        label: '2',
        artifactDigest: `sha256:${'b'.repeat(64)}`,
        manifest: first.version.manifest
      });
      await catalog.publish(publisher, first.itemId, next.id, 1);
      const conflict = await published('Conflicting', {
        dependencies: [dependency(first), { itemId: first.itemId, versionId: next.id }]
      });
      await expect(service.configurationGraph(owner, input(conflict))).rejects.toMatchObject({
        code: 'app_store_dependency_invalid'
      });
    });
    it('rejects duplicate configuration declarations without inventing field values', async () => {
      const root = await published('Duplicate', {
        configuration: [
          { key: 'same', kind: 'string', required: false },
          { key: 'same', kind: 'number', required: false }
        ]
      });
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_configuration_invalid'
      });
    });
    it('fails source and serving-host authority before returning declarations', async () => {
      const root = await published('Root');
      const before = await counts();
      source.mockRejectedValueOnce(new AppStoreError('app_store_forbidden'));
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_forbidden'
      });
      supported.mockRejectedValueOnce(new AppStoreError('app_store_host_unsupported'));
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_host_unsupported'
      });
      expect(await counts()).toEqual(before);
    });
    it('retains only same-root effective withdrawals and still rejects explicit revocation and another target', async () => {
      const leaf = await published('Leaf');
      const root = await published('Root', { dependencies: [dependency(leaf)] });
      const plan = await store.createPlan(
        owner,
        { ...input(root), versionPolicy: 'fixed', configuration: [] },
        testHost
      );
      await store.commit(owner, plan.id, 'install');
      const scope = await testScope(store, owner);
      const claim = (await store.claimPreparation(30000, scope))!;
      expect(
        await store.completePreparation(
          claim.id,
          claim.attempt,
          testReceipt(claim, { kind: 'content', reference: root.version.artifactDigest }),
          scope
        )
      ).toBe(true);
      await catalog.withdraw(publisher, leaf.itemId, 1);
      await catalog.withdraw(publisher, root.itemId, 1);
      expect((await service.configurationGraph(owner, input(root))).graph).toHaveLength(2);
      const other = await published('Other root', { dependencies: [dependency(leaf)] });
      await expect(service.configurationGraph(owner, input(other))).rejects.toMatchObject({
        code: 'app_store_not_found'
      });
      await expect(
        service.configurationGraph(owner, input(root), { ...testHost, hostId: newEntityId() })
      ).rejects.toMatchObject({ code: 'app_store_target_conflict' });
      await catalog.revokeVersion(publisher, leaf.itemId, leaf.versionId, 2);
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_version_revoked'
      });
    });
    it('deduplicates an actual shared dependency without dropping its declaration', async () => {
      const leaf = await published('Shared', {
        configuration: [{ key: 'region', kind: 'string', required: true }]
      });
      const left = await published('Left', { dependencies: [dependency(leaf)] });
      const right = await published('Right', { dependencies: [dependency(leaf)] });
      const root = await published('Root', { dependencies: [dependency(left), dependency(right)] });
      const result = await service.configurationGraph(owner, input(root));
      expect(result.graph.map((node) => node.itemId)).toEqual([
        root.itemId,
        left.itemId,
        leaf.itemId,
        right.itemId
      ]);
      expect(result.graph.find((node) => node.itemId === leaf.itemId)?.configuration).toEqual(
        leaf.version.manifest.configuration
      );
    });
    it('rejects an unpublished dependency even when the item has another published version', async () => {
      const leaf = await published('Leaf');
      const draft = await catalog.appendVersion(publisher, leaf.itemId, {
        label: 'draft',
        artifactDigest: `sha256:${'b'.repeat(64)}`,
        manifest: leaf.version.manifest
      });
      const root = await published('Root', {
        dependencies: [{ itemId: leaf.itemId, versionId: draft.id }]
      });
      await expect(service.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_unpublished'
      });
    });
    it('bounds the real dependency graph at 128 nodes and rejects the 129th', async () => {
      let root = await published('Leaf');
      for (let i = 1; i < 128; i++)
        root = await published(`Node ${i}`, { dependencies: [dependency(root)] });
      const before = await counts();
      expect((await service.configurationGraph(owner, input(root))).graph).toHaveLength(128);
      const tooLarge = await published('Node 129', { dependencies: [dependency(root)] });
      await expect(service.configurationGraph(owner, input(tooLarge))).rejects.toMatchObject({
        code: 'app_store_dependency_invalid'
      });
      expect(await counts()).toEqual(before);
    });
    it('requires a trusted serving target and does not accept a forged host identity', async () => {
      const root = await published('Root');
      const unavailable = new AppStoreManagementService(catalog, store, {});
      await expect(unavailable.configurationGraph(owner, input(root))).rejects.toMatchObject({
        code: 'app_store_host_unavailable'
      });
      await expect(
        store.configurationGraph(owner, input(root), {
          kind: 'server-service',
          host: 'web',
          hostId: newEntityId()
        })
      ).rejects.toMatchObject({ code: 'app_store_host_unsupported' });
    });

    it('does not grant withdrawal retention to a pending plan or another owner', async () => {
      const root = await published('Root');
      const plan = await store.createPlan(
        owner,
        { ...input(root), versionPolicy: 'fixed', configuration: [] },
        testHost
      );
      await store.commit(owner, plan.id, 'pending');
      await catalog.withdraw(publisher, root.itemId, 1);
      await expect(store.configurationGraph(owner, input(root), testHost)).rejects.toMatchObject({
        code: 'app_store_not_found'
      });
      await expect(
        store.configurationGraph({ kind: 'account', id: newEntityId() }, input(root), testHost)
      ).rejects.toMatchObject({ code: 'app_store_not_found' });
    });
    it('serves strict authenticated HTTP input using the trusted target and no caller settings', async () => {
      const { root } = await chain();
      const before = await counts();
      const response = await post(input(root));
      expect(response.statusCode).toBe(200);
      expect(response.json().graph).toHaveLength(3);
      expect(await counts()).toEqual(before);
      for (const extra of [
        { configuration: [] },
        { target: testHost },
        { owner },
        { settings: {} }
      ])
        expect((await post({ ...input(root), ...extra })).statusCode).toBe(400);
      expect((await post(input(root), '', 'https://untrusted.example')).statusCode).toBe(403);
      principal = null;
      expect((await post(input(root))).statusCode).toBe(401);
    });
    it('retains enterprise authorization and blocks private dependency disclosure in HTTP', async () => {
      const hidden = await published('Private', {}, 'owner');
      const root = await published('Root', { dependencies: [dependency(hidden)] });
      expect((await post(input(root))).statusCode).toBe(404);
      const publicRoot = await published('Public');
      const enterpriseId = newEntityId();
      expect((await post(input(publicRoot), `?enterpriseId=${enterpriseId}`)).statusCode).toBe(200);
      expect(source).toHaveBeenLastCalledWith(
        { kind: 'enterprise', id: enterpriseId },
        expect.arrayContaining([expect.objectContaining(dependency(publicRoot))])
      );
      enterpriseAllowed = false;
      expect((await post(input(publicRoot), `?enterpriseId=${enterpriseId}`)).statusCode).toBe(403);
      principal = { owner: { kind: 'local-owner', id: newEntityId() } };
      enterpriseAllowed = true;
      expect((await post(input(publicRoot), `?enterpriseId=${enterpriseId}`)).statusCode).toBe(403);
    });
  });
}
