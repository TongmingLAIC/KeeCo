import { createPluginTarget } from '@keeco/agent-runtime';
import { sessionCatalogRead } from '@keeco/contracts';
import { readHostBundle } from '@keeco/plugins/composition';
import { expect, it, vi } from 'vitest';
import { bundledPluginCatalog } from '../apps/api/src/bundled-plugin-catalog.js';
import { createSessionCatalog } from '../apps/api/src/session-catalog.js';
import { customMcpSupply } from '../apps/api/src/custom-mcp-connector.js';
import {
  readSessionStandardProducts,
  withSessionProductCatalog
} from '../apps/api/src/session-product-catalog.js';
import { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';
import {
  actor,
  buildSupply,
  BUNDLE_SECRET,
  harness,
  installPackage,
  principal
} from './fixtures/mcp-installed/helpers.js';

const user = { tenantId: actor.tenantId, userId: actor.subjectId };
const options = { workspaceId: principal.workspaceId };

it('distinguishes an uninstalled MCP from a disabled installation without activating either', async () => {
  const h = harness();
  try {
    const revision = await h.service.importPackage(
      actor,
      buildSupply('https://example.org/mcp'),
      'import'
    );
    const products = vi.fn(() => readSessionStandardProducts(h.service, user, options));
    const search = createSessionCatalog({
      allowed: async () => true,
      plugins: async () => [],
      standardProducts: products,
      agents: () => null,
      skills: vi.fn(),
      community: async () => null
    });
    const query = { source: 'host', kind: 'mcp', query: revision.packageKey, limit: 8 } as const;
    expect((await search(user, query, 'context')).items).toEqual([]);
    expect(products).not.toHaveBeenCalled();
    expect((await search(user, query)).items).toMatchObject([
      { id: revision.packageKey, status: 'not-installed' }
    ]);
    const find = (docs: ReturnType<typeof withSessionProductCatalog>) =>
      docs.filter((doc) => doc.product.packageKey === revision.packageKey);
    const before = find(withSessionProductCatalog([], await products()));
    expect(before).toMatchObject([
      { catalogKind: 'mcp', context: { installation: 'not-installed' } }
    ]);
    expect(JSON.stringify(before)).not.toContain(BUNDLE_SECRET);
    const row = await h.service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install'
    });
    await h.service.importPackage(
      actor,
      buildSupply('https://example.org/mcp', { marker: 'winter' }),
      'upgrade',
      revision.digest
    );
    expect(
      (await products()).filter((product) => product.packageKey === revision.packageKey)
    ).toMatchObject([{ revision: { digest: revision.digest }, installation: { id: row.id } }]);
    const mcp = new StandardMcpSession(
      h.service,
      h.owner,
      h.installedStore,
      createPluginTarget([]),
      options.workspaceId
    );
    const docs = find(withSessionProductCatalog(await mcp.catalog(user), await products()));
    expect(docs).toMatchObject([
      {
        catalogKind: 'mcp',
        sessionInstallation: {
          id: row.id,
          desiredState: 'disabled',
          observedState: 'installed_disabled'
        }
      }
    ]);
    expect(docs[0]?.sessionExecution).toBeUndefined();
    expect((await search(user, query)).items).toMatchObject([{ id: row.id, status: 'disabled' }]);
    const read = () =>
      search(user, {
        source: 'host',
        kind: 'mcp',
        limit: 1,
        [sessionCatalogRead]: { id: row.id }
      });
    const detail = await read();
    expect(detail.items).toMatchObject([
      { id: row.id, status: 'disabled', detail: { version: 'autumn' } }
    ]);
    expect(JSON.stringify(detail)).not.toContain(BUNDLE_SECRET);
    expect(JSON.stringify(detail)).not.toMatch(/winter|https:\/\/example.org|headers/);
    h.platformPermission.allowed = false;
    await expect(products()).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await read()).items).toEqual([]);
    expect(await search(user, query)).toMatchObject({
      items: [],
      unavailableSources: ['standard-products']
    });
  } finally {
    await h.owner.close();
  }
});

it('keeps private MCP labels and unavailable local files out of search', async () => {
  const h = harness();
  try {
    const { supply, packageKey } = customMcpSupply(actor, {
      idempotencyKey: 'private',
      mcpServers: {
        'Private connection': { type: 'streamable-http', url: 'https://example.org/mcp' }
      }
    });
    const { revision } = await installPackage(h, supply, {
      scopeKind: 'user',
      scopeId: actor.subjectId,
      install: packageKey + ':install'
    });
    const other = await readSessionStandardProducts(
      h.service,
      { ...user, userId: 'other' },
      options
    );
    expect(other.some((item) => item.packageKey === packageKey)).toBe(false);
    const localFiles = vi.fn(
      async () =>
        new Map([
          [
            revision.packageId,
            {
              id: revision.packageId,
              path: '',
              version: '',
              identity: '',
              stamp: '',
              state: 'missing' as const
            }
          ]
        ])
    );
    const own = await readSessionStandardProducts(h.service, user, { ...options, localFiles });
    expect(localFiles).toHaveBeenCalledWith(user, true);
    expect(own.some((item) => item.packageKey === packageKey)).toBe(false);
  } finally {
    await h.owner.close();
  }
});

it('preserves enterprise admission on a mounted product and does not offer personal-only bundles', async () => {
  const h = harness();
  try {
    const office = await readHostBundle('documents');
    const hostBundles = [office];
    const enterprise = await readSessionStandardProducts(h.service, user, {
      ...options,
      hostBundles,
      nativeBundles: hostBundles
    });
    expect(enterprise.some((item) => item.packageKey === office.supply.packageKey)).toBe(false);
    const products = await readSessionStandardProducts(h.service, user, {
      ...options,
      hostBundles
    });
    const [mounted] = bundledPluginCatalog([
      { id: 'keeco-office', name: office.supply.packageKey, active: true }
    ]);
    const denied = {
      ...mounted!,
      context: {
        ...mounted!.context,
        admission: 'session_unavailable' as const,
        admissionReason: 'enterprise_grant_required' as const
      }
    };
    const merged = withSessionProductCatalog([denied], products);
    expect(
      merged.filter(
        (doc) =>
          doc.product.packageKey === 'office' || doc.product.packageKey === office.supply.packageKey
      )
    ).toEqual([denied]);
    expect(merged.every((doc) => !doc.sessionExecution)).toBe(true);
    const imported = await h.service.importPackage(actor, office.supply, 'office');
    const row = await h.service.install(actor, {
      packageId: imported.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: 'host:' + office.supply.packageKey
    });
    const disabled = withSessionProductCatalog(
      [denied],
      await readSessionStandardProducts(h.service, user, { ...options, hostBundles })
    );
    expect(disabled[0]?.sessionInstallation).toMatchObject({
      id: row.id,
      desiredState: 'disabled'
    });
    expect(disabled[0]?.context.admissionReason).toBeUndefined();
    expect(denied.context.admissionReason).toBe('enterprise_grant_required');
  } finally {
    await h.owner.close();
  }
});
