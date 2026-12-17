import type { Pool } from 'pg';
import { beforeEach, expect, it, vi } from 'vitest';
import type { InstalledSkillEntry, SessionPluginSelection } from '@keeco/contracts';
import {
  allowedEnterpriseResources,
  ownedResourceInstallations,
  readResourceIdentity
} from '@keeco/identity';
import type { CordisPluginDocument } from '../apps/api/src/cordis-plugin-catalog.js';
import {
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

it('filters each complete version and never turns a Plugin grant into a Skill grant', async () => {
  const data = [skill(['one', 'two'], ['one']), skill(['two'])];
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Skill:one', 'Plugin:plugin']));
  const result = await sessionSkillAccess(pool, actor, { data, unavailable: ['community'] });
  expect(result.data).toEqual([{ ...data[0], versions: [data[0]!.versions[1]] }]);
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
  expect(ownedResourceInstallations).toHaveBeenCalledWith(pool, 'account', 'tenant', [
    { kind: 'Plugin', id: 'plugin' }
  ]);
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
  expect(docs[1]?.sessionExecution).toBeUndefined();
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
  expect(result[1]?.sessionExecution?.selection.operations).toEqual(['a#read']);
});

it('bypasses only a live personal scope and rejects mismatched membership', async () => {
  const docs = [plugin(install('plugin'))];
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
  expect((await sessionPluginAccess(pool, actor, docs))[0]?.sessionExecution).toBeUndefined();
  expect((await sessionSkillAccess(pool, actor, catalog)).data).toEqual([]);
  expect(allowedEnterpriseResources).not.toHaveBeenCalled();
  expect(ownedResourceInstallations).not.toHaveBeenCalled();
});
