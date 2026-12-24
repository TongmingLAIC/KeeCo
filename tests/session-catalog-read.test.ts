import { expect, it, vi } from 'vitest';
import { createSessionCatalogRanker, sessionCatalogRead } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { AppStoreError, type AppStoreManagementService } from '@keeco/plugin-platform/resources';
import { createSessionCatalog, type CatalogSources } from '../apps/api/src/session-catalog.js';
import type { CordisPluginDocument } from '../apps/api/src/cordis-plugin-catalog.js';

const actor = { tenantId: newEntityId(), userId: newEntityId() };
const sources: CatalogSources = {
  allowed: async () => true,
  plugins: vi.fn(),
  agents: () => null,
  skills: vi.fn(),
  community: async () => null
};

it('avoids external discovery for native IDs and rechecks a named external agent on each read', async () => {
  const agents = vi.fn(() => null);
  let allowed = true;
  const externalAgents = vi.fn(async () => [
    {
      provider: 'codex' as const,
      name: 'Codex',
      aliases: [],
      installed: true,
      available: true,
      state: 'available' as const,
      message: '',
      installationUrl: '',
      authentication: 'not-checked' as const,
      supportedProtocols: ['ACP']
    }
  ]);
  const search = createSessionCatalog({
    ...sources,
    agents,
    externalAgents,
    externalAgentAuthorized: async () => allowed
  });
  const read = (id: string) =>
    search(actor, { kind: 'agent', source: 'host', limit: 1, [sessionCatalogRead]: { id } });
  await read(newEntityId());
  expect(externalAgents).not.toHaveBeenCalled();
  expect((await read('codex')).items).toMatchObject([
    { status: 'ready', detail: { capabilities: ['ACP'] } }
  ]);
  allowed = false;
  const denied = (await read('codex')).items[0];
  expect(denied?.status).toBe('unauthorized');
  expect(denied).not.toHaveProperty('detail');
  expect(agents).toHaveBeenCalledTimes(1);
});

it('reads an exact authorized model beyond the first page without ranking or exposing provider JSON', async () => {
  const row = {
    name: 'Example',
    modelId: 'example',
    upstreamModelId: 'private-upstream',
    modelTypes: ['language'],
    modelFeatures: ['vision'],
    nativeProtocols: ['openai.chat'],
    pricing: {
      currency: 'USD',
      inputPer1k: '0.001',
      outputPer1k: 0.004,
      secret: 'private-price-key'
    },
    maxOutputTokens: 1024,
    contextLength: 8192,
    webSearchEnabled: false,
    status: 'enabled'
  };
  const models = Array.from({ length: 65 }, () => ({ ...row, id: newEntityId() }));
  const target = models.at(-1)!;
  const rank = createSessionCatalogRanker();
  let allowed = true;
  const search = createSessionCatalog(
    {
      ...sources,
      allowed: async () => allowed,
      models: async () => models
    },
    rank
  );
  const before = rank.stats();
  const read = (id = target.id) =>
    search(actor, { kind: 'model', source: 'host', limit: 1, [sessionCatalogRead]: { id } });
  expect((await read('Example')).items).toEqual([]);
  const result = await read();
  expect(result).toMatchObject({
    hasMore: false,
    items: [
      {
        id: target.id,
        model: {
          types: ['language'],
          features: ['vision'],
          protocols: ['openai.chat'],
          contextLength: 8192
        },
        detail: {
          pricing: { currency: 'USD', inputPer1k: '0.001', outputPer1k: '0.004' },
          maxOutputTokens: 1024,
          webSearchEnabled: false
        }
      }
    ]
  });
  expect(JSON.stringify(result)).not.toMatch(/private-|secret|keywords/);
  target.pricing.inputPer1k = 'private-price-key';
  expect((await read()).items[0]?.detail?.pricing).not.toHaveProperty('inputPer1k');
  models.push({ ...target });
  expect((await read()).items).toEqual([]);
  models.pop();
  target.status = 'disabled';
  expect((await read()).items).toEqual([]);
  expect(rank.stats()).toEqual(before);
  allowed = false;
  await expect(read()).rejects.toThrow('catalog_access_denied');
});

it('returns public product declarations only, and hides details when a grant is required', async () => {
  const id = newEntityId();
  const document: CordisPluginDocument = {
    schemaVersion: 'keeco.plugin.display/v4',
    actions: [],
    context: {
      kind: 'enterprise',
      installation: 'installed',
      health: 'available',
      admission: 'session_available'
    },
    product: {
      sourceNamespace: 'enterprise',
      packageKey: 'calendar',
      name: 'Calendar',
      summary: '',
      publisher: 'Example',
      publisherOrigin: 'third-party',
      distributionSource: 'enterprise',
      delivery: 'builtin-static',
      sceneTags: ['meeting'],
      contracts: [],
      documentation: 'private documentation'
    },
    release: {
      sourceNamespace: 'enterprise',
      releaseId: newEntityId(),
      releaseDigest: 'private-digest',
      version: '2.5',
      protocol: 'builtin',
      delivery: 'builtin-static',
      compatibility: {},
      permissionSummary: ['calendar.read'],
      publishedAt: '',
      catalogOnly: true
    },
    sessionInstallation: { id, scopeKind: 'tenant', controlVersion: 2 },
    sessionExecution: {
      selection: { installationId: id, controlVersion: 2, operations: ['private-op'] }
    }
  };
  const search = createSessionCatalog({ ...sources, plugins: async () => [document] });
  const query = { source: 'host', kind: 'plugin', limit: 1 } as const;
  const read = () => search(actor, { ...query, [sessionCatalogRead]: { id } });
  const card = (await search(actor, query)).items[0];
  expect(card?.revision).toBe('2');
  expect(card).not.toHaveProperty('detail');
  const result = await read();
  expect(result.items).toMatchObject([
    { id, detail: { publisher: 'Example', version: '2.5', permissions: ['calendar.read'] } }
  ]);
  expect(JSON.stringify(result)).not.toMatch(/private|sessionExecution|selection/);
  document.sessionInstallation = { id, scopeKind: 'tenant', controlVersion: 3 };
  document.sessionExecution = {
    selection: { installationId: id, controlVersion: 3, operations: ['private-op'] }
  };
  expect((await read()).items[0]?.revision).toBe('3');
  document.context = {
    ...document.context,
    admission: 'session_unavailable',
    admissionReason: 'enterprise_grant_required'
  };
  const denied = await read();
  expect(denied.items[0]).toMatchObject({ status: 'unauthorized' });
  expect(denied.items[0]).not.toHaveProperty('detail');
});

it('reads the exact store item under the live owner, preserving browse visibility and withdrawal', async () => {
  const id = newEntityId();
  const owner = { kind: 'account' as const, id: newEntityId() };
  const item = {
    id,
    kind: 'workflow',
    name: 'Public flow',
    summary: '',
    publisherName: 'Publisher'
  };
  const version = {
    id: newEntityId(),
    label: 'v1',
    manifest: {
      capabilities: [{ name: 'Reports' }],
      permissions: ['reports.read'],
      configuration: ['private configuration']
    }
  };
  const detail = vi.fn().mockResolvedValue({ item, version });
  const browse = vi.fn();
  const service = {
    detail,
    browse,
    listInstallations: async () => []
  } as unknown as AppStoreManagementService;
  const search = createSessionCatalog({ ...sources, store: async () => ({ owner, service }) });
  const read = () =>
    search(actor, { kind: 'workflow', source: 'market', limit: 1, [sessionCatalogRead]: { id } });
  const result = await read();
  expect(detail).toHaveBeenCalledExactlyOnceWith(owner, id);
  expect(browse).not.toHaveBeenCalled();
  expect(result.items).toMatchObject([
    {
      id,
      revision: version.id,
      detail: {
        version: 'v1',
        publisher: 'Publisher',
        capabilities: ['Reports'],
        permissions: ['reports.read']
      }
    }
  ]);
  expect(JSON.stringify(result)).not.toMatch(/private configuration/);
  detail.mockResolvedValueOnce({ item, version, catalogListed: false });
  expect((await read()).items).toEqual([]);
  detail.mockRejectedValueOnce(new AppStoreError('app_store_not_found'));
  expect((await read()).items).toEqual([]);
});

it('keeps a community ID local and does not consult the store for a non-store identifier', async () => {
  const store = vi.fn();
  const listing = {
    name: 'Example',
    id: 'remote-product',
    tags: ['folder'],
    version: 'v2',
    summary: '',
    publisher: { label: 'Example', kind: 'team' as const },
    detailUrl: 'https://example.org/'
  };
  const directory = vi.fn(async () => ({ items: [listing], total: 1 }));
  const search = createSessionCatalog({
    ...sources,
    store,
    community: async () => ({ search: directory })
  });
  const result = await search(actor, {
    kind: 'plugin',
    source: 'market',
    limit: 1,
    [sessionCatalogRead]: { id: listing.id }
  });
  expect(result.items).toMatchObject([
    { id: listing.id, detail: { publisher: 'Example', tags: ['folder'] } }
  ]);
  expect(directory).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    category: 'plugins',
    locale: 'zh-CN',
    q: ''
  });
  expect(store).not.toHaveBeenCalled();
});
