import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LinkeeCommunity,
  type CommunityActor,
  type CommunityDirectoryRow
} from '@keeco/plugins/linkee-community';

const actor: CommunityActor = { tenantId: 'tenant-1', subjectId: 'user-1' };
const service = () => {
  // The market gate is covered by the connection tests; stub it so these
  // cases exercise only the query and row mapping.
  vi.spyOn(LinkeeCommunity.prototype, 'requireMarketAuthorization').mockResolvedValue(undefined);
  return new LinkeeCommunity(
    { origin: 'http://127.0.0.1:8080' },
    null,
    new AbortController().signal
  );
};

function stubRemote(payload: unknown) {
  return vi
    .spyOn(
      LinkeeCommunity.prototype as unknown as {
        readCatalog: (actor: CommunityActor, url: URL) => Promise<unknown>;
      },
      'readCatalog'
    )
    .mockResolvedValue(payload);
}

function lastUrl(mock: ReturnType<typeof stubRemote>): URL {
  const call = mock.mock.calls.at(-1);
  if (!call) throw new Error('remote catalog was not called');
  return call[1];
}

afterEach(() => vi.restoreAllMocks());

const row = (extra: Record<string, unknown> = {}) => ({
  id: 'cap_1',
  name: '翻译助手',
  kind: 'plugin',
  summary: '跨语言翻译',
  catalogMetadata: { tags: ['ai'] },
  ...extra
});

describe('LinkeeCommunity.search request passthrough', () => {
  it('sends sort=default and no filter parameters when only paging is given', async () => {
    const remote = stubRemote({ items: [row()], total: 1 });
    const community = service();
    const page = await community.search(actor, { category: 'plugins', limit: 50, offset: 0 });
    const url = lastUrl(remote);
    expect(url.pathname).toBe('/api/capabilities');
    expect(url.searchParams.get('sort')).toBe('default');
    expect(url.searchParams.get('tag')).toBeNull();
    expect(url.searchParams.get('publisher')).toBeNull();
    expect(url.searchParams.get('system')).toBeNull();
    expect(url.searchParams.get('clientType')).toBeNull();
    expect(url.searchParams.get('contributor')).toBeNull();
    expect(url.searchParams.get('industry')).toBeNull();
    expect(page.total).toBe(1);
    expect(page.items[0]?.publisher).toBeNull();
    expect(page.items[0]?.detailUrl).toBe('http://127.0.0.1:8080/hub/plugins/detail?id=cap_1');
  });

  it('passes sort, tag, publisher, system, clientType, contributor and industry to the remote', async () => {
    const remote = stubRemote({ items: [], total: 0 });
    const community = service();
    await community.search(actor, {
      category: 'agents',
      limit: 50,
      offset: 25,
      sort: 'recent',
      tag: ['ai', 'data'],
      publisher: ['team:1b671a71-e138-4121-a27f-26a487fbe6f5', 'official:linkee'],
      system: 'linux',
      clientType: 'desktop',
      contributor: 'team',
      industry: 'education'
    });
    const params = lastUrl(remote).searchParams;
    expect(params.get('hub')).toBe('agents');
    expect(params.get('sort')).toBe('recent');
    expect(params.getAll('tag')).toEqual(['ai', 'data']);
    expect(params.getAll('publisher')).toEqual([
      'team:1b671a71-e138-4121-a27f-26a487fbe6f5',
      'official:linkee'
    ]);
    expect(params.get('system')).toBe('linux');
    expect(params.get('clientType')).toBe('desktop');
    expect(params.get('contributor')).toBe('team');
    expect(params.get('industry')).toBe('education');
    expect(params.get('limit')).toBe('50');
    expect(params.get('offset')).toBe('25');
  });
});

describe('LinkeeCommunity.search row enrichment', () => {
  it('maps publisher, heat, icon, latest version and source org onto rows', async () => {
    stubRemote({
      items: [
        row({
          id: 'cap_team',
          latestVersion: '1.2.0',
          iconUrl: 'https://cdn.example.test/icon.png',
          heat: 1500,
          team: {
            id: '1b671a71-e138-4121-a27f-26a487fbe6f5',
            name: '灵玑团队',
            logoUrl: 'https://cdn.example.test/team.png'
          },
          contributorType: 'team',
          publishSource: 'community',
          sourceOrg: { name: '教育研究院', orgKind: 'education' }
        }),
        row({ id: 'cap_official', publishSource: 'linkee-kaiwu', contributorType: 'platform' }),
        row({ id: 'cap_personal', contributorType: 'individual' }),
        row({ id: 'cap_catalog', sourceOrg: { name: '开放收录', orgKind: 'community' } })
      ],
      total: 4
    });
    const community = service();
    const page = await community.search(actor, { category: 'plugins', limit: 50, offset: 0 });
    const byId = new Map<string, CommunityDirectoryRow>(page.items.map((item) => [item.id, item]));
    expect(byId.get('cap_team')?.publisher).toEqual({
      label: '灵玑团队',
      logoUrl: 'https://cdn.example.test/team.png',
      kind: 'team'
    });
    expect(byId.get('cap_team')?.latestVersion).toBe('1.2.0');
    expect(byId.get('cap_team')?.version).toBe('1.2.0');
    expect(byId.get('cap_team')?.heat).toBe(1500);
    expect(byId.get('cap_team')?.iconUrl).toBe('https://cdn.example.test/icon.png');
    expect(byId.get('cap_team')?.sourceOrgName).toBe('教育研究院');
    expect(byId.get('cap_team')?.sourceOrgKind).toBe('education');
    expect(byId.get('cap_official')?.publisher).toEqual({ label: '灵玑', kind: 'official' });
    expect(byId.get('cap_personal')?.publisher).toEqual({ label: '个人发布', kind: 'individual' });
    expect(byId.get('cap_catalog')?.publisher).toEqual({ label: '开放收录', kind: 'catalog' });
  });

  it('keeps rows usable when the remote omits every enriched field', async () => {
    stubRemote({ items: [row({ catalogMetadata: undefined })], total: 1 });
    const community = service();
    const page = await community.search(actor, { category: 'plugins', limit: 50, offset: 0 });
    const item = page.items[0]!;
    expect(item.tags).toEqual([]);
    expect(item.version).toBeNull();
    expect(item.latestVersion).toBeUndefined();
    expect(item.iconUrl).toBeNull();
    expect(item.heat).toBeNull();
    expect(item.publisher).toBeNull();
    expect(item.sourceOrgName).toBeUndefined();
    expect(item.sourceOrgKind).toBeUndefined();
  });
});

describe('LinkeeCommunity.facets', () => {
  it('queries the facets endpoint without paging and forwards the response shape', async () => {
    const remote = stubRemote({
      platforms: [{ value: 'linux', count: 2 }],
      publishers: [
        { value: 'team:1b671a71-e138-4121-a27f-26a487fbe6f5', count: 1, label: '灵玑团队', heat: 3 }
      ],
      tags: [{ value: 'ai', count: 5, heat: 1 }]
    });
    const community = service();
    const facets = await community.facets(actor, {
      category: 'plugins',
      q: '翻译',
      tag: ['ai'],
      system: 'windows'
    });
    const url = lastUrl(remote);
    expect(url.pathname).toBe('/api/capabilities/facets');
    expect(url.searchParams.get('sort')).toBeNull();
    expect(url.searchParams.get('limit')).toBeNull();
    expect(url.searchParams.get('offset')).toBeNull();
    expect(url.searchParams.get('hub')).toBe('capabilities');
    expect(url.searchParams.get('q')).toBe('翻译');
    expect(url.searchParams.getAll('tag')).toEqual(['ai']);
    expect(url.searchParams.get('system')).toBe('windows');
    expect(facets.platforms).toEqual([{ value: 'linux', count: 2 }]);
    expect(facets.publishers).toEqual([
      { value: 'team:1b671a71-e138-4121-a27f-26a487fbe6f5', count: 1, label: '灵玑团队', heat: 3 }
    ]);
    expect(facets.tags).toEqual([{ value: 'ai', count: 5, heat: 1 }]);
  });
});
