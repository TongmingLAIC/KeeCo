import type { Pool } from 'pg';
import { beforeEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { SessionSkillProviders } from '@keeco/plugins/skills';
import { InMemorySkillStore, SkillService } from '@keeco/skills';
import type { InstalledSkillEntry, SessionPluginSelection } from '@keeco/contracts';
import {
  allowedEnterpriseResources,
  ownedResourceInstallations,
  readResourceIdentity
} from '@keeco/identity';
import type { CordisPluginDocument } from '../apps/api/src/cordis-plugin-catalog.js';
import { cordisSessionItems } from '../apps/api/src/cordis-plugin-views.js';
import { createSessionCatalog, type SessionCatalogActor } from '../apps/api/src/session-catalog.js';
import { installedSessionSkillProvider } from '../apps/api/src/session-skill-providers.js';
import { sessionSkillItems } from '../apps/api/src/session-skill-search.js';
import {
  canReviewResourceRequests,
  sessionPluginAccess,
  sessionSkillAccess
} from '../apps/api/src/web/session-catalog-access.js';

vi.mock('@keeco/identity', async (original) => ({
  ...(await original<typeof import('@keeco/identity')>()),
  readResourceIdentity: vi.fn(),
  allowedEnterpriseResources: vi.fn(),
  ownedResourceInstallations: vi.fn()
}));

const pool = {} as Pool;
const actor = {
  tenantId: 'tenant',
  userId: 'member',
  authentication: { kind: 'account-session' as const, accountId: 'account', sessionId: 'session' }
};
const member = {
  tenant_id: actor.tenantId,
  id: actor.userId,
  kind: 'organization',
  name: 'Organization'
};
const identity = { accountId: actor.authentication.accountId, personal: true, members: [member] };
const install = (installationId: string, operations = ['run']): SessionPluginSelection => ({
  installationId,
  controlVersion: 1,
  operations
});
function plugin(selection: SessionPluginSelection): CordisPluginDocument {
  return {
    actions: [],
    schemaVersion: 'keeco.plugin.display/v4',
    release: null,
    product: {
      sourceNamespace: 'bundled',
      packageKey: 'websearch',
      name: 'Web',
      summary: '',
      publisher: 'KeeCo',
      publisherOrigin: 'first-party',
      distributionSource: 'bundled',
      delivery: 'builtin-static',
      sceneTags: [],
      contracts: []
    },
    context: {
      kind: 'enterprise',
      health: 'available',
      installation: 'installed',
      admission: 'session_available'
    },
    sessionExecution: { selection }
  };
}
function skill(...versions: string[][]): InstalledSkillEntry {
  return {
    name: 'Skill',
    description: '',
    state: 'active',
    skillId: versions[0]?.[0] ?? null,
    source: {
      kind: 'standard',
      installationId: 'plugin',
      packageId: 'package',
      packageKey: 'docs',
      memberKey: 'read',
      slug: 'read',
      publisher: {}
    },
    versions: versions.map((ids, i) => ({
      label: String(i),
      selections: ids.map((skillId) => ({ skillId, revisionId: 'revision-' + i }))
    }))
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readResourceIdentity).mockResolvedValue(identity);
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set());
  vi.mocked(ownedResourceInstallations).mockResolvedValue(new Set());
});

function catalogSources(documents: CordisPluginDocument[] = [], data: InstalledSkillEntry[] = []) {
  return {
    allowed: vi.fn(async () => true),
    canManageGrants: vi.fn(async () => false),
    standardProducts: async () => [],
    plugins: vi.fn(async (scope: SessionCatalogActor) =>
      sessionPluginAccess(pool, scope, documents)
    ),
    skills: vi.fn(async (scope: SessionCatalogActor) =>
      sessionSkillAccess(pool, scope, { data, unavailable: [] })
    ),
    agents: () => null,
    community: vi.fn(async () => null)
  };
}

it('discovers a review link from the live account and directory without a management credential', async () => {
  const directory = {
    effectivePermissions: vi.fn().mockResolvedValue(['capability.policy.manage'])
  };
  const search = createSessionCatalog({
    ...catalogSources(),
    canManageGrants: (scope) => canReviewResourceRequests(pool, directory, scope)
  });
  const query = { source: 'host', reviewRequests: true, limit: 1 } as const;
  expect((await search(actor, query)).reviewUrl).toContain('tid=tenant&requests=pending');
  expect(directory.effectivePermissions).toHaveBeenCalledWith('tenant', 'member');
  directory.effectivePermissions.mockResolvedValueOnce(['workspace.access']);
  expect((await search(actor, query)).reviewUrl).toBeUndefined();
  vi.mocked(readResourceIdentity).mockResolvedValueOnce({ ...identity, members: [] });
  expect((await search(actor, query)).reviewUrl).toBeUndefined();
  expect(directory.effectivePermissions).toHaveBeenCalledTimes(2);
});

it('returns the protected review link only to authorized host searches without reading any catalog', async () => {
  const sources = catalogSources();
  const search = createSessionCatalog(sources);
  const scope = { ...actor, tenantId: 'org & team' };
  const query = { source: 'host', kind: 'plugin', reviewRequests: true, limit: 1 } as const;
  const empty = { items: [], hasMore: false, unavailableSources: [] };
  expect(await search(scope, query)).toEqual(empty);
  sources.canManageGrants.mockResolvedValue(true);
  expect(await search(scope, query)).toEqual({
    ...empty,
    reviewUrl: '/console/resource-grants?tid=org%20%26%20team&requests=pending'
  });
  expect(await search(scope, { ...query, source: 'market' })).toEqual(empty);
  sources.allowed.mockResolvedValueOnce(false);
  await expect(search(scope, query)).rejects.toThrow('catalog_access_denied');
  expect(sources.canManageGrants).toHaveBeenCalledTimes(2);
  expect(sources.plugins).not.toHaveBeenCalled();
  expect(sources.skills).not.toHaveBeenCalled();
  expect(sources.community).not.toHaveBeenCalled();
  expect(await search(scope, query, 'context')).toEqual(empty);
  expect(sources.plugins).toHaveBeenCalledOnce();
});

it('rechecks exact host entries and requests only the missing pins of the preferred skill version', async ({
  onTestFinished
}) => {
  const data = [skill(['granted', 'missing-a', 'missing-b'], ['fallback'])];
  const sources = catalogSources([], data);
  const root = new Context();
  onTestFinished(() => root.fiber.dispose());
  const service = new SkillService(new InMemorySkillStore());
  new SessionSkillProviders(root);
  root.sessionSkills.registerProvider(
    'installed',
    installedSessionSkillProvider(sources.skills, () => service)
  );
  const search = createSessionCatalog({
    ...sources,
    skills: (scope) => root.sessionSkills.list(scope, { includeUnavailableItems: true })
  });
  const target = { kind: 'skill', id: 'docs/read' } as const;
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Skill:granted']));
  const result = await search(actor, { source: 'host', kind: 'skill', limit: 1 });
  expect(result.items).toMatchObject([{ ...target, status: 'unauthorized' }]);
  expect(JSON.stringify(result)).not.toMatch(/missing-a|missing-b|fallback|revision-/);
  expect(await search.requestable(actor, [target, { kind: 'skill', id: 'Skill' }])).toEqual([
    { kind: 'Skill', id: 'missing-a' },
    { kind: 'Skill', id: 'missing-b' }
  ]);
  expect(await search.requestable(actor, [{ kind: 'skill', id: 'Skill' }])).toEqual([]);
  expect(await search.requestable(actor, [{ kind: 'skill', id: 'missing-a' }])).toEqual([]);
  data.push(skill(['ambiguous']));
  expect(await search.requestable(actor, [target])).toEqual([]);
  data.pop();
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Skill:fallback']));
  expect(await search.requestable(actor, [target])).toEqual([]);
  sources.skills.mockRejectedValueOnce(new Error('outage'));
  await expect(search.requestable(actor, [target])).rejects.toThrow('catalog_unavailable');
  expect(sources.community).not.toHaveBeenCalled();
});

it('maps visible tools to their exact installation and distinct MCP components on each read', async () => {
  const shared = {
    ...plugin(install('shared')),
    sessionInstallation: { id: 'shared', scopeKind: 'tenant' as const, controlVersion: 1 }
  };
  const mcp = {
    ...shared,
    catalogKind: 'mcp' as const,
    sessionExecution: { selection: install('shared', ['a#read', 'b#read', 'a#write']) }
  };
  const sources = catalogSources([shared, mcp]);
  const search = createSessionCatalog(sources);
  const tools = [
    { kind: 'plugin', id: 'shared' },
    { kind: 'mcp', id: 'shared' }
  ] as const;
  expect(await search.requestable(actor, tools)).toEqual([
    { kind: 'Plugin', id: 'shared' },
    { kind: 'Mcp', id: 'shared/a' },
    { kind: 'Mcp', id: 'shared/b' }
  ]);
  vi.mocked(allowedEnterpriseResources).mockResolvedValueOnce(new Set(['Mcp:shared/a']));
  expect(await search.requestable(actor, tools)).toEqual([{ kind: 'Plugin', id: 'shared' }]);
  vi.mocked(readResourceIdentity).mockResolvedValueOnce({
    ...identity,
    members: [{ ...member, kind: 'personal' }]
  });
  expect(await search.requestable(actor, tools)).toEqual([]);
  const cached = await sessionPluginAccess(pool, actor, [shared, mcp]);
  sources.plugins.mockResolvedValueOnce(cached);
  expect(await search.requestable(actor, tools)).toEqual([]);
  await expect(
    search.requestable({ tenantId: actor.tenantId, userId: actor.userId }, tools)
  ).rejects.toThrow('catalog_access_denied');
  sources.allowed.mockResolvedValueOnce(false);
  await expect(search.requestable(actor, tools)).rejects.toThrow('catalog_access_denied');
  expect(sources.plugins).toHaveBeenCalledTimes(4);
});

it('filters each complete version and never turns a Plugin grant into a Skill grant', async () => {
  const data = [skill(['one', 'two'], ['one']), skill(['two'])];
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Skill:one', 'Plugin:plugin']));
  const result = await sessionSkillAccess(pool, actor, { data, unavailable: ['community'] });
  expect(result.data).toEqual([{ ...data[0], versions: [data[0]!.versions[1]] }]);
  expect(sessionSkillItems(result).map((row) => row.status)).toEqual(['ready', 'unauthorized']);
  expect(result.unavailableItems?.[0]).toMatchObject({
    admissionReason: 'enterprise_grant_required'
  });
  expect(JSON.stringify(result.unavailableItems)).not.toContain('revision-two');
  expect(result.unavailable).toEqual(['community']);
  expect(data[0]?.versions).toHaveLength(2);
  expect(readResourceIdentity).toHaveBeenCalledWith(pool, {
    account: actor.authentication,
    user: { id: actor.userId, tenantId: actor.tenantId }
  });
  expect(allowedEnterpriseResources).toHaveBeenCalledWith(pool, 'account', 'tenant', [
    { kind: 'Skill', id: 'one' },
    { kind: 'Skill', id: 'two' }
  ]);
});

it('honors private installations without treating a public store listing as permission', async () => {
  const item = skill(['one']);
  const account = {
    ...item,
    source: {
      kind: 'published' as const,
      enterprise: false,
      installationId: 'mine',
      itemId: 'store',
      publisher: 'Publisher'
    }
  };
  const shared = { ...account, source: { ...account.source, enterprise: true } };
  vi.mocked(ownedResourceInstallations).mockResolvedValue(new Set(['Plugin:plugin']));
  const result = await sessionSkillAccess(pool, actor, {
    data: [item, account, shared],
    unavailable: []
  });
  expect(result.data).toEqual([item, account]);
  expect(result.unavailableItems).toMatchObject([{ status: 'unauthorized', id: 'resource:store' }]);
  expect(ownedResourceInstallations).toHaveBeenCalledWith(pool, 'account', 'tenant', [
    { kind: 'Plugin', id: 'plugin' }
  ]);
});

it('keeps disabled and unready skills out of both the execution list and grant diagnostics', async () => {
  const pending = skill();
  const disabled = { ...pending, state: 'installed_disabled' };
  const published = {
    ...pending,
    state: 'disabled',
    source: {
      kind: 'published' as const,
      enterprise: true,
      installationId: 'shared',
      itemId: 'published',
      publisher: 'Publisher'
    }
  };
  const result = await sessionSkillAccess(pool, actor, {
    data: [pending, disabled, published],
    unavailable: []
  });
  expect(result.data).toEqual([]);
  expect(sessionSkillItems(result).map((row) => row.status)).toEqual([
    'unavailable',
    'disabled',
    'disabled'
  ]);
  for (const item of sessionSkillItems(result)) {
    expect(item.admissionReason).toBeUndefined();
    expect(item.revision).toBeUndefined();
  }
});

it('matches installed plugins by installation and MCP tools by installation and component', async () => {
  const mcp: CordisPluginDocument = {
    ...plugin(install('first', ['a#read', 'b#read', 'a#write', 'broken', 'a#'])),
    catalogKind: 'mcp'
  };
  const other = { ...mcp, ...plugin(install('second', ['a#read'])) };
  const docs = [plugin(install('first')), mcp, other, plugin(install('second', []))];
  vi.mocked(readResourceIdentity).mockResolvedValue({
    ...identity,
    members: [{ ...member, kind: 'team' }]
  });
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(
    new Set(['Mcp:first/a', 'Plugin:second'])
  );
  const result = await sessionPluginAccess(pool, actor, docs);
  expect(result.map((d) => d.sessionExecution?.selection.operations)).toEqual([
    undefined,
    ['a#read', 'a#write'],
    undefined,
    []
  ]);
  expect(result[0]?.product).toEqual(docs[0]?.product);
  expect(result[0]?.context.admission).toBe('session_unavailable');
  expect(mcp.sessionExecution?.selection.operations).toHaveLength(5);
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set());
  expect((await sessionPluginAccess(pool, actor, docs)).every((d) => !d.sessionExecution)).toBe(
    true
  );
});

it('never falls back from an installation to a same-named bundled capability', async () => {
  const builtin = plugin({
    cordis: { sourceNamespace: 'bundled', packageKey: 'websearch' },
    operations: ['web.search#query', 'research.fetch']
  });
  builtin.sessionModule = {
    name: 'websearch',
    entryId: 'web',
    capabilities: ['web.search', 'research.fetch'],
    inject: [],
    provide: [],
    configurable: false
  };
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Plugin:websearch']));
  const docs = await sessionPluginAccess(pool, actor, [
    builtin,
    plugin(install('installed', ['web.search#query']))
  ]);
  expect(docs[0]?.sessionExecution?.selection.operations).toEqual(['web.search#query']);
  expect(docs[0]?.sessionModule?.capabilities).toEqual(['web.search']);
  expect(docs[0]?.context.admissionReason).toBeUndefined();
  expect(docs[1]?.sessionExecution).toBeUndefined();
});

it.each(['organization', 'team'])(
  'reports missing grants for ready %s session tools',
  async (kind) => {
    vi.mocked(readResourceIdentity).mockResolvedValue({
      ...identity,
      members: [{ ...member, kind }]
    });
    const office = plugin({
      cordis: { sourceNamespace: 'bundled', packageKey: 'office' },
      operations: ['office.use#create']
    });
    office.product.packageKey = 'office';
    office.sessionModule = {
      name: '@keeco/plugins/documents',
      entryId: 'keeco-office',
      capabilities: ['office.use'],
      inject: [],
      provide: [],
      configurable: false
    };
    const [item] = cordisSessionItems(await sessionPluginAccess(pool, actor, [office]));
    const search = createSessionCatalog(catalogSources([office]));
    expect(await search.requestable(actor, [{ kind: 'plugin', id: 'office' }])).toEqual([
      { kind: 'Plugin', id: 'office' }
    ]);
    expect(item).toMatchObject({
      selectable: false,
      abilities: [],
      cordisDocument: {
        context: { admission: 'session_unavailable', admissionReason: 'enterprise_grant_required' }
      },
      statusDetail: expect.stringContaining('未授权')
    });
    vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Plugin:office']));
    const [granted] = await sessionPluginAccess(pool, actor, [office]);
    expect(granted).toBe(office);
    expect(granted?.context.admissionReason).toBeUndefined();
  }
);

it('does not blame grants when an operation cannot be mapped or the host is not ready', async () => {
  const row = {
    ...plugin(install('shared')),
    sessionInstallation: { id: 'shared', scopeKind: 'tenant' as const, controlVersion: 1 }
  };
  const [shared, ...others] = await sessionPluginAccess(pool, actor, [
    row,
    { ...row, context: { ...row.context, health: 'unavailable' } },
    { ...row, context: { ...row.context, configuration: 'required' } },
    { ...row, catalogKind: 'mcp' }
  ]);
  expect(shared?.context.admissionReason).toBe('enterprise_grant_required');
  for (const other of others) expect(other.context.admissionReason).toBeUndefined();
});

it('requires live ownership of private plugin and MCP installations', async () => {
  const personal = {
    ...plugin(install('private')),
    sessionInstallation: { id: 'private', scopeKind: 'user' as const, controlVersion: 1 }
  };
  const mcp = {
    ...personal,
    catalogKind: 'mcp' as const,
    sessionExecution: { selection: install('private', ['a#read', 'b#read']) }
  };
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(
    new Set(['Plugin:private', 'Mcp:private/b'])
  );
  vi.mocked(ownedResourceInstallations).mockResolvedValue(new Set(['Mcp:private/a']));
  const result = await sessionPluginAccess(pool, actor, [personal, mcp]);
  expect(result[0]?.sessionExecution).toBeUndefined();
  expect(result[0]?.context.admissionReason).toBeUndefined();
  expect(result[1]?.sessionExecution?.selection.operations).toEqual(['a#read']);
});

it('bypasses only a live personal scope and rejects mismatched membership', async () => {
  const docs = [
    {
      ...plugin(install('plugin')),
      sessionInstallation: { id: 'plugin', scopeKind: 'tenant' as const, controlVersion: 1 }
    }
  ];
  const catalog = { data: [skill(['one'])], unavailable: [] };
  vi.mocked(readResourceIdentity).mockResolvedValue({
    ...identity,
    members: [{ ...member, kind: 'personal' }]
  });
  expect(await sessionPluginAccess(pool, actor, docs)).toBe(docs);
  expect(await sessionSkillAccess(pool, actor, catalog)).toBe(catalog);
  vi.mocked(readResourceIdentity).mockResolvedValue({
    ...identity,
    members: [{ ...member, id: 'someone-else' }]
  });
  const [unverified] = await sessionPluginAccess(pool, actor, docs);
  expect(unverified?.sessionExecution).toBeUndefined();
  expect(unverified?.context.admissionReason).toBeUndefined();
  expect(sessionSkillItems(await sessionSkillAccess(pool, actor, catalog))).toEqual([]);
  expect(allowedEnterpriseResources).not.toHaveBeenCalled();
  expect(ownedResourceInstallations).not.toHaveBeenCalled();
});
