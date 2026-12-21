import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createSessionCatalogRanker,
  sessionCatalogContracts,
  sessionCatalogProducts,
  sessionCatalogQuery,
  sessionCatalogRead,
  type CatalogAssetKind,
  type SessionCatalogItem,
  type SessionCatalogSearchRow
} from '@keeco/contracts';
import {
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  WorkflowInstallationService,
  WorkflowLifecycleService
} from '@keeco/agent-platform';
import { createSessionCatalog, type CatalogSources } from '../apps/api/src/session-catalog.js';
import { CatalogInstallations } from '../apps/api/src/session-catalog/installations.js';
import type { CordisPluginDocument } from '../apps/api/src/cordis-plugin-catalog.js';
import { definition, start, end, literal, edge } from './helpers/graph-driver-fixtures.js';
import { seedAgentSource } from './helpers/agent-source-evidence.js';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';

const actor = { tenantId: newEntityId(), userId: newEntityId() };
function catalog(overrides: Partial<CatalogSources> = {}) {
  const sources: CatalogSources = {
    allowed: async () => true,
    plugins: vi.fn(async () => []),
    models: vi.fn(async () => []),
    workflows: vi.fn(async () => null),
    skills: vi.fn(async () => ({ data: [], unavailable: [] })),
    agents: vi.fn(() => null),
    community: vi.fn(async () => null),
    ...overrides
  };
  const rank = createSessionCatalogRanker();
  let last: readonly SessionCatalogSearchRow[] = [];
  function capture<T extends SessionCatalogSearchRow>(
    rows: readonly T[],
    query: string | undefined,
    scope?: string,
    limit?: number
  ) {
    last = rows;
    return rank(rows, query, scope, limit);
  }
  const search = createSessionCatalog(sources, Object.assign(capture, { stats: rank.stats }));
  return {
    sources,
    search,
    contracts: (kind: CatalogAssetKind, id: string) =>
      last.find((row) => row.kind === kind && row.id === id)?.contracts,
    find: (query: unknown) => search(actor, sessionCatalogQuery.parse(query))
  };
}

it('only consults requested domains and refreshes authorization before each search', async () => {
  let allowed = true;
  const model = {
    id: newEntityId(),
    name: 'Atlas',
    modelId: 'atlas-image',
    upstreamModelId: 'atlas-vision',
    modelTypes: ['image'],
    modelFeatures: ['vision'],
    providerCapabilities: ['text-input', 'image-output', 'tools', 'web-search'] as const,
    webSearchEnabled: false,
    maxOutputTokens: 1024,
    nativeProtocols: ['openai.chat'],
    contextLength: 8192,
    status: 'enabled',
    providerId: 'private-provider',
    protocolCapabilities: { secret: 'credential' }
  };
  const models = vi.fn(async () => [model, { ...model, id: 'disabled', status: 'disabled' }]);
  const { find, sources, contracts } = catalog({
    allowed: async () => allowed,
    models,
    connectedModels: async () => {
      throw new Error('connection unavailable');
    }
  });
  const query = { kinds: ['model', 'model'], query: 'openai.chat vision image 8192' };
  const result = await find(query);
  expect(result.items).toHaveLength(1);
  expect(result.items[0]).toMatchObject({
    id: model.id,
    kind: 'model',
    status: 'ready',
    model: {
      types: ['image'],
      features: ['vision'],
      protocols: ['openai.chat'],
      contextLength: 8192
    }
  });
  expect(contracts('model', model.id)).toEqual([
    {
      objects: ['image'],
      inputs: ['text'],
      outputs: ['image'],
      constraints: expect.arrayContaining([
        'tools',
        'openai.chat',
        'no-web-search',
        'contextLength:8192',
        'maxOutputTokens:1024'
      ])
    }
  ]);
  expect(contracts('model', model.id)?.[0]?.constraints).not.toContain('web-search');
  expect(JSON.stringify(result)).not.toMatch(
    /private-provider|credential|keywords|atlas-vision|contracts/
  );
  expect(result.unavailableSources).toEqual(['connected-models']);
  allowed = false;
  await expect(find(query)).rejects.toThrow('catalog_access_denied');
  expect(models).toHaveBeenCalledTimes(1);
  for (const read of [
    sources.plugins,
    sources.workflows,
    sources.skills,
    sources.agents,
    sources.community
  ])
    expect(read).not.toHaveBeenCalled();
  expect(sessionCatalogQuery.safeParse({ ...query, kind: 'skill' }).success).toBe(false);
});

function document(id: string, mcp = false): CordisPluginDocument {
  return {
    schemaVersion: 'keeco.plugin.display/v4',
    release: null,
    actions: [],
    ...(mcp ? { catalogKind: 'mcp' } : {}),
    product: {
      name: id,
      packageKey: id,
      summary: '',
      publisher: 'KeeCo',
      publisherOrigin: 'first-party',
      sourceNamespace: 'bundled',
      delivery: 'builtin-static',
      distributionSource: 'bundled',
      sceneTags: [],
      contracts: []
    },
    context: {
      kind: 'public',
      health: 'available',
      installation: 'installed',
      admission: 'session_available'
    },
    sessionExecution: { selection: { installationId: id, controlVersion: 1, operations: ['do'] } }
  };
}

it('projects only currently callable product rows once per wave and strips the declarations', async () => {
  const blocked = document('blocked');
  blocked.context.admission = 'session_unavailable';
  blocked.context.admissionReason = 'enterprise_grant_required';
  const { search, contracts } = catalog({
    plugins: async (_actor, kind) =>
      kind === 'mcp' ? [document('shared', true)] : [document('shared'), blocked]
  });
  let allowed = true;
  const describe = vi.fn(
    async (items: readonly SessionCatalogItem[]) =>
      new Map(
        allowed ? items.map((item) => [item, [{ operation: item.kind + '.inspect' }]] as const) : []
      )
  );
  const query = {
    source: 'host' as const,
    limit: 8,
    query: 'shared',
    [sessionCatalogContracts]: describe
  };
  const result = await search(actor, { ...query, kinds: ['plugin', 'mcp'] });
  expect(describe).toHaveBeenCalledTimes(1);
  expect(describe.mock.calls[0]![0].map((item) => [item.kind, item.id])).toEqual([
    ['plugin', 'shared'],
    ['mcp', 'shared']
  ]);
  expect(contracts('plugin', 'shared')).toEqual([{ operation: 'plugin.inspect' }]);
  expect(contracts('mcp', 'shared')).toEqual([{ operation: 'mcp.inspect' }]);
  expect(contracts('plugin', 'blocked')).toBeUndefined();
  expect(result.items).toHaveLength(2);
  expect(JSON.stringify(result)).not.toMatch(/contracts|\.inspect/);
  allowed = false;
  await search(actor, { ...query, kinds: ['plugin', 'mcp'] });
  expect(contracts('plugin', 'shared')).toBeUndefined();
  expect(contracts('mcp', 'shared')).toBeUndefined();
  allowed = true;
  describe.mockClear();
  const fallback = await search(actor, { ...query, query: 'zzznomatch', prefer: ['plugin'] });
  expect(describe.mock.calls.map(([rows]) => rows.map((row) => row.kind))).toEqual([
    ['plugin'],
    ['mcp']
  ]);
  expect(fallback[sessionCatalogProducts]).toHaveLength(2);
  expect(JSON.stringify(fallback[sessionCatalogProducts])).not.toMatch(/contracts|\.inspect/);
  describe.mockClear();
  await search(actor, { ...query, source: 'market', kind: 'plugin' });
  await search(actor, { ...query, kind: 'plugin' }, 'context');
  await search(actor, { ...query, kind: 'plugin', [sessionCatalogRead]: { id: 'shared' } });
  await search(actor, { ...query, kind: 'plugin', query: undefined });
  expect(describe).not.toHaveBeenCalled();
});

it('uses a callable skill invocation without indexing the source or its instructions', async () => {
  const skill = {
    name: 'Report',
    skillId: 'report',
    state: 'installed',
    invocationName: 'export-report',
    source: { kind: 'imported' as const, remoteAssetId: 'private-source' },
    versions: [{ label: 'v1', selections: [{ skillId: 'report', revisionId: 'v1' }] }]
  };
  const { find, contracts } = catalog({
    skills: async () => ({
      data: [skill, { ...skill, skillId: 'blocked', state: 'disabled' }],
      unavailable: []
    })
  });
  const result = await find({ kind: 'skill', query: 'export-report' });
  expect(contracts('skill', 'report')).toEqual([{ operation: 'export-report' }]);
  expect(contracts('skill', 'skill:blocked')).toBeUndefined();
  expect(JSON.stringify(result)).not.toMatch(/private-source|contracts|export-report/);
});

it('only stops after a complete, ready hit from a healthy preferred source', async () => {
  const plugins = vi.fn(async (_actor: typeof actor, kind: 'mcp' | 'plugin') => [
    document('Atlas', kind === 'mcp')
  ]);
  const { find, sources } = catalog({ plugins });
  const result = await find({ query: 'Atlas', prefer: ['plugin'] });
  expect(result).toMatchObject({ items: [{ kind: 'plugin' }], searchedKinds: ['plugin'] });
  expect(plugins).toHaveBeenCalledExactlyOnceWith(
    actor,
    'plugin',
    expect.any(CatalogInstallations)
  );
  expect(sources.models).not.toHaveBeenCalled();
  expect(sources.skills).not.toHaveBeenCalled();
  expect(sources.workflows).not.toHaveBeenCalled();
  expect(sources.agents).not.toHaveBeenCalled();
});

it.each(['partial', 'unready', 'failed'])(
  'widens a %s preferred search once, keeping earlier candidates',
  async (reason) => {
    const plugins = vi.fn(async (_actor: typeof actor, kind: 'mcp' | 'plugin') => {
      const entry = document('Atlas', kind === 'mcp');
      if (kind === 'plugin' && reason === 'unready') entry.context.configuration = 'required';
      return [entry];
    });
    const { find, sources } = catalog({ plugins });
    const result = await find({
      prefer: reason === 'failed' ? ['plugin', 'workflow'] : ['plugin'],
      query: reason === 'partial' ? 'Atlas missingword' : 'Atlas'
    });
    expect(result.searchedKinds).toBeUndefined();
    expect(result.items.map((item) => item.kind).sort()).toEqual(['mcp', 'plugin']);
    expect(plugins.mock.calls.map(([, kind]) => kind)).toEqual(['plugin', 'mcp']);
    expect(sources.workflows).toHaveBeenCalledTimes(1);
    expect(sources.models).toHaveBeenCalledTimes(1);
    expect(result.unavailableSources).toContain('workflows');
  }
);

it.each([true, false])(
  'shares only requested installation reads within one wave (metadata %s)',
  async (metadataOnly) => {
    const principal = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user' as const
    };
    const service = {
      listInstallations: vi.fn(async () => []),
      installationContext: vi.fn(async () => [])
    };
    const read = metadataOnly ? service.installationContext : service.listInstallations;
    const { find } = catalog({
      plugins: async (_, kind, wave) => {
        const component = kind === 'plugin' ? 'bundle-host' : 'mcp-server';
        await wave.read(service, principal, metadataOnly, component);
        if (kind === 'plugin') await wave.read(service, principal, metadataOnly, component);
        if (!kind) throw new Error('expected a single product kind');
        return [document(kind, kind === 'mcp')];
      }
    });
    expect((await find({ kinds: ['mcp', 'plugin'] })).items).toHaveLength(2);
    expect(read).toHaveBeenCalledExactlyOnceWith(principal, ['bundle-host', 'mcp-server']);
    expect((await find({ kind: 'plugin' })).items).toMatchObject([{ kind: 'plugin' }]);
    expect(read).toHaveBeenNthCalledWith(2, principal, 'bundle-host');
    expect((await find({ kind: 'mcp' })).items).toMatchObject([{ kind: 'mcp' }]);
    expect(read).toHaveBeenNthCalledWith(3, principal, 'mcp-server');
    expect(read).toHaveBeenCalledTimes(3);
    expect(
      metadataOnly ? service.listInstallations : service.installationContext
    ).not.toHaveBeenCalled();
    const wave = new CatalogInstallations(['plugin']);
    await wave.read(service, principal, metadataOnly, 'bundle-host');
    await expect(
      wave.read(service, { ...principal, subjectId: newEntityId() }, metadataOnly, 'bundle-host')
    ).rejects.toThrow('scope_mismatch');
    await expect(wave.read(service, principal, !metadataOnly, 'bundle-host')).rejects.toThrow(
      'scope_mismatch'
    );
    await expect(wave.read(service, principal, metadataOnly, 'mcp-server')).rejects.toThrow(
      'out_of_scope'
    );
  }
);

it('isolates a failed installation source without retrying the same component twice', async () => {
  const service = {
    listInstallations: vi.fn(async (_actor, filter) => {
      if (filter !== 'mcp-server') throw new Error('damaged bundle');
      return [];
    }),
    installationContext: vi.fn(async () => [])
  };
  const principal = {
    tenantId: actor.tenantId,
    subjectId: actor.userId,
    subjectKind: 'user' as const
  };
  const { find } = catalog({
    plugins: async (_, kind, wave) => {
      const component = kind === 'plugin' ? 'bundle-host' : 'mcp-server';
      await wave.read(service, principal, false, component);
      await wave.read(service, principal, false, component);
      if (!kind) throw new Error('expected a single product kind');
      return [document(kind, kind === 'mcp')];
    }
  });
  expect(await find({ kinds: ['plugin', 'mcp'] })).toMatchObject({
    items: [{ kind: 'mcp' }],
    unavailableSources: ['plugins']
  });
  expect(service.listInstallations).toHaveBeenCalledTimes(3);
  expect(service.installationContext).not.toHaveBeenCalled();
});

it('keeps the complete operation fallback private and confined to requested products', async () => {
  const plugins = vi.fn(async () => [
    document('mcp', true),
    ...Array.from({ length: 56 }, (_, i) => document('app-' + i))
  ]);
  const { find, search } = catalog({ plugins });
  const result = await find({ kind: 'plugin', query: 'unmatchedxxx' });
  expect(plugins).toHaveBeenCalledExactlyOnceWith(
    actor,
    'plugin',
    expect.any(CatalogInstallations)
  );
  expect(result[sessionCatalogProducts]).toHaveLength(56);
  expect(result[sessionCatalogProducts]?.at(-1)).toMatchObject({ id: 'app-55', kind: 'plugin' });
  expect(result[sessionCatalogProducts]?.[0]).not.toHaveProperty('keywords');
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    items: [],
    hasMore: false,
    unavailableSources: []
  });
  const mcp = await find({ kind: 'mcp' });
  expect(mcp.items).toMatchObject([{ id: 'mcp', kind: 'mcp' }]);
  const mixed = await find({ kinds: ['plugin', 'mcp'], limit: 1 });
  expect(mixed.items).toHaveLength(1);
  expect(mixed.hasMore).toBe(true);
  expect(mixed[sessionCatalogProducts]).toBeUndefined();
  expect(JSON.parse(JSON.stringify(mixed)).items).toHaveLength(1);
  const context = await search(actor, {
    kinds: ['mcp', 'plugin'],
    source: 'host',
    limit: 50,
    [sessionCatalogProducts]: true
  });
  expect(context[sessionCatalogProducts]).toHaveLength(51);
  expect(context[sessionCatalogProducts]?.[0]?.kind).toBe('mcp');
});

it('keeps market queries local and limits community lookups to supported domains', async () => {
  const search = vi.fn(async () => ({
    items: [
      {
        name: 'Example',
        id: 'entry',
        publisher: null,
        tags: ['project'],
        version: null,
        summary: '',
        detailUrl: 'https://example.org/'
      }
    ],
    total: 1
  }));
  const community = vi.fn(async () => ({ search }));
  const { find, sources } = catalog({ community });
  const result = await find({
    source: 'market',
    kinds: ['mcp', 'skill', 'workflow', 'model'],
    query: 'project'
  });
  expect(community).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledWith(expect.anything(), {
    category: 'mcp',
    locale: 'zh-CN',
    q: ''
  });
  expect(search).toHaveBeenCalledWith(expect.anything(), {
    category: 'skills',
    locale: 'zh-CN',
    q: ''
  });
  expect(result.items.map((item) => item.kind).sort()).toEqual(['mcp', 'skill']);
  expect(result.unavailableSources).toEqual(['store']);
  expect(sources.models).not.toHaveBeenCalled();
  expect(sources.workflows).not.toHaveBeenCalled();
});

it('finds installed agents beyond the first draft page and rechecks their release grants', async () => {
  const store = new InMemoryAgentPlatformStore();
  const { agent, scope, author } = await seedAgentSource(store);
  const lifecycle = new AgentLifecycleService(store);
  const target = { tenantId: scope.tenantId, actor: scope.userId, agentId: agent.id };
  const { candidate } = await lifecycle.createCandidate({ ...target, requiredSuites: ['fixture'] });
  const { revision } = await recordApprovalFixture(store, lifecycle, {
    ...target,
    candidateId: candidate.id,
    outcome: 'approved',
    evidenceSetDigest: candidate.candidateDigest,
    waiverSetDigest: candidate.candidateDigest,
    policyRevision: 'fixture',
    attestationKeyId: 'fixture',
    attestation: 'fixture'
  });
  const { release } = await lifecycle.publishRelease({
    ...target,
    revisionId: revision!.id,
    channel: 'stable',
    releaseNotes: 'fixture'
  });
  await lifecycle.install({ ...target, releaseId: release.id });
  for (let i = 0; i < 51; i++)
    await author.createAgent({ tenantId: scope.tenantId, actor: scope.userId, name: 'Draft ' + i });
  const granted = new Set([release.id]);
  const { search, contracts } = catalog({
    agents: () => ({ authoring: author, lifecycle, grantedReleases: async () => granted })
  });
  const query = sessionCatalogQuery.parse({ kind: 'agent' });
  expect((await search(scope, query)).items).toMatchObject([
    { id: agent.id, status: 'ready', name: 'Source history' }
  ]);
  const lookup = await search(scope, { ...query, query: 'offline source history' });
  expect(contracts('agent', agent.id)).toMatchObject([
    {
      volatile: true,
      constraints: expect.arrayContaining(['network denied', 'platform', 'conversation'])
    }
  ]);
  expect(JSON.stringify([lookup, contracts('agent', agent.id)])).not.toMatch(
    /Help with the report|instructions|guardrails/
  );
  expect(JSON.stringify(lookup)).not.toContain('contracts');
  const read = () => search(scope, { ...query, [sessionCatalogRead]: { id: agent.id } });
  const result = await read();
  expect(result.items).toMatchObject([
    {
      revision: release.id,
      detail: {
        definition: 'installed',
        networkPolicy: 'isolated',
        deploymentTarget: 'platform',
        triggers: ['conversation']
      }
    }
  ]);
  expect(JSON.stringify(result)).not.toMatch(/Help with the report|instructions|guardrails/);
  granted.clear();
  expect((await search(scope, query)).items).toEqual([]);
  expect((await read()).items).toEqual([]);
});

it('keeps workflow ownership, publication, installation and current grants distinct', async () => {
  const store = new InMemoryAgentPlatformStore();
  const service = new WorkflowAuthoringService(store);
  const lifecycle = new WorkflowLifecycleService(store);
  const installations = new WorkflowInstallationService(store, { authorize: async () => true });
  const owner = { ownerId: newEntityId(), tenantId: actor.tenantId, subjectId: actor.userId };
  const spec = definition([start(), end(literal('private-workflow-body'))], [edge('start', 'end')]);
  const { workflow } = await service.createWorkflow({
    tenantId: actor.tenantId,
    actor: actor.userId,
    name: 'Payroll',
    spec: { ...spec, metadata: { ...spec.metadata, tags: ['closing'] } }
  });
  const { workflow: other } = await service.createWorkflow({
    tenantId: actor.tenantId,
    actor: newEntityId(),
    name: 'Other owner'
  });
  const granted = new Set([workflow.id]);
  const { find, search, contracts } = catalog({
    workflows: async () => ({
      service,
      lifecycle,
      installations,
      owner,
      canManage: false,
      granted: async () => granted
    })
  });
  const query = { kind: 'workflow', query: 'closing' };
  const read = (id = workflow.id) =>
    search(actor, {
      kind: 'workflow',
      source: 'host',
      limit: 1,
      [sessionCatalogRead]: { id }
    });
  expect((await read(other.id)).items).toEqual([]);
  expect((await read(newEntityId())).items).toEqual([]);
  const draft = await read();
  expect(draft.items).toMatchObject([
    {
      detail: {
        definition: 'draft',
        inputs: ['string'],
        outputs: ['string'],
        nodeCount: 2,
        nodeKinds: ['Start', 'End']
      }
    }
  ]);
  expect(JSON.stringify(draft)).not.toMatch(
    /private-workflow-body|schemaRef|expression|controlEdges/
  );
  expect((await find({ kind: 'workflow' })).items).toMatchObject([
    {
      id: workflow.id,
      status: 'listed',
      workflow: { releaseStatus: 'not_released', installed: false }
    }
  ]);
  const target = { tenantId: actor.tenantId, workflowId: workflow.id, actor: actor.userId };
  const { candidate } = await lifecycle.createCandidate(target);
  await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
  const admission = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
  const { release } = await lifecycle.publishRelease({
    ...target,
    revisionId: admission.revision!.id,
    channel: 'stable',
    environmentId: newEntityId()
  });
  expect((await find(query)).items).toMatchObject([
    { status: 'not-installed', workflow: { releaseStatus: 'stable', tags: ['closing'] } }
  ]);
  await service.saveDraft({
    ...target,
    expectedVersion: 1,
    spec: definition([start('#/schemas/list'), end()], [edge('start', 'end')], 'list')
  });
  expect((await read()).items).toMatchObject([
    { detail: { definition: 'release', inputs: ['string'] } }
  ]);
  const installed = await installations.install(owner, workflow.id, release.id);
  const runContract = vi.spyOn(installations, 'runContract');
  const lookup = async () => {
    await find({ ...query, query: 'run closing' });
    return contracts('workflow', workflow.id);
  };
  const cold = [{ objects: ['closing'], constraints: ['stable'] }];
  await find({ ...query, query: 'closing' });
  expect(contracts('workflow', workflow.id)).toEqual(cold);
  expect(await lookup()).toEqual(cold);
  expect(runContract).not.toHaveBeenCalled();
  const installedDetail = await read();
  expect(installedDetail.items).toMatchObject([
    { detail: { definition: 'installed', inputs: ['string'] } }
  ]);
  expect((await find(query)).items).toMatchObject([
    { status: 'ready', workflow: { installed: true }, revision: release.id }
  ]);
  const warm = await lookup();
  expect(warm).toEqual([
    {
      volatile: true,
      objects: ['closing'],
      inputs: ['string'],
      outputs: ['string'],
      constraints: expect.arrayContaining(['stable'])
    }
  ]);
  expect(JSON.stringify(warm)).not.toMatch(
    /private-workflow-body|schemaRef|expression|controlEdges/
  );
  expect(runContract).toHaveBeenCalledTimes(1);
  const pin = await installations.resolve(owner, installed.id, installed.version);
  const resolve = vi.spyOn(installations, 'resolve');
  resolve.mockResolvedValueOnce({
    ...pin,
    runtime: { ...pin.runtime, runtimeRevisionDigest: 'sha256:' + '0'.repeat(64) }
  });
  expect(await lookup()).toBeUndefined();
  resolve.mockResolvedValueOnce({
    ...pin,
    installation: Object.assign({ ...pin.installation }, { ownerId: newEntityId() })
  });
  expect(await lookup()).toBeUndefined();
  resolve.mockClear();
  granted.clear();
  expect(await lookup()).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
  expect((await find(query)).items).toMatchObject([{ status: 'unavailable' }]);
  expect((await read()).items[0]).not.toHaveProperty('detail');
  granted.add(workflow.id);
  expect(await lookup()).toEqual(warm);
  await installations.update(owner, installed.id, installed.version, release.id);
  expect(await lookup()).toEqual(cold);
  expect(runContract).toHaveBeenCalledTimes(1);
  await lifecycle.revokeRelease({ ...target, releaseId: release.id, reasonCode: 'withdrawn' });
  expect((await find(query)).items).toMatchObject([
    { status: 'unavailable', workflow: { releaseStatus: 'revoked' } }
  ]);
  expect((await read()).items[0]).not.toHaveProperty('detail');
});
