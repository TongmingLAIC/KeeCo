import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import { configureLinkeeMemPlugin, linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import { memoryRegistryContribution } from '@keeco/plugins/memory/host/registry';
import type { MemoryServerStatus } from '@keeco/plugins/memory/public';
import { SqliteDatabase } from '@keeco/storage';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';

it('creates a personal MCP installation, rejects invalid endpoints and preserves receipts across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-custom-mcp-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let app = Fastify();
  const original = {
    tenantId: newEntityId(),
    subjectId: newEntityId(),
    subjectKind: 'user' as const
  };
  let actor: typeof original | null = original;
  let allowed = true;
  let installAllowed = false;
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const setup = async () =>
    new StandardPluginService(
      await openSqliteStandardPluginStore(db, async (tenantId) => ({
        kind: 'enterprise',
        id: tenantId
      })),
      {
        artifacts,
        authority: {
          authorize: async (_actor, action) => allowed && (action !== 'install' || installAllowed)
        }
      }
    );
  let service = await setup();
  let failure: 'engine' | 'listener' | undefined;
  let starts = 0;
  const memoryServer = {
    start: async () => {
      starts++;
      if (failure) throw new Error('test startup failure');
    },
    status: async (): Promise<MemoryServerStatus> =>
      failure
        ? { state: 'failed', reason: failure }
        : { state: 'running', origin: 'http://127.0.0.1:12001' }
  };
  const mount = () =>
    registerStandardPluginRoutes(app, {
      service,
      resolveActor: () => actor,
      mcpRegistry: {
        discovery: [{ name: 'LinkeeMem', url: 'https://example.com/mcp' }],
        contributions: [memoryRegistryContribution(memoryServer)]
      },
      memoryServer,
      builtins: [linkeeMemOffer],
      customMcpPrograms: () => ['reports']
    });
  mount();
  const url = '/api/v1/standard-plugins/mcp-registrations';
  const name = '我的工具';
  const endpoint = 'https://example.com/mcp';
  const payload = {
    mcpServers: { [name]: { type: 'streamable-http', url: endpoint } },
    idempotencyKey: 'request-1'
  };
  const create = (body: object = payload) => app.inject({ method: 'POST', url, payload: body });
  try {
    const registry = () => app.inject({ url: '/api/v1/standard-plugins/mcp-registry' });
    actor = null;
    expect((await registry()).statusCode).toBe(401);
    expect((await create()).statusCode).toBe(401);
    actor = original;
    allowed = false;
    expect((await registry()).statusCode).toBe(403);
    expect((await create()).statusCode).toBe(403);
    allowed = true;
    for (const invalid of [
      'http://example.com/mcp',
      'https://user:secret@example.com/mcp',
      'https://example.com/mcp#fragment',
      'file:///tmp/mcp'
    ])
      expect(
        (await create({ ...payload, mcpServers: { [name]: { url: invalid } } })).statusCode
      ).toBe(400);
    expect(
      (
        await create({
          name,
          url: endpoint,
          transport: 'streamable-http',
          idempotencyKey: 'legacy'
        })
      ).statusCode
    ).toBe(400);
    expect(
      (await create({ ...payload, mcpServers: { [name]: { url: endpoint, type: 'invalid' } } }))
        .statusCode
    ).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url, payload: { ...payload, scopeId: 'someone-else' } }))
        .statusCode
    ).toBe(400);
    // A failed install leaves a recoverable import; retry completes the same package.
    expect((await create()).statusCode).toBe(403);
    expect((await app.inject({ url })).json()).toEqual({ stdioPrograms: ['reports'] });
    expect((await registry()).json().entries).toEqual([
      { kind: 'discovered', role: 'client', name: 'LinkeeMem', url: endpoint }
    ]);
    installAllowed = true;
    const first = await create();
    expect(first.statusCode, first.body).toBe(200);
    const connector = first.json().plugin;
    expect(connector).toMatchObject({ name: '我的工具', status: 'installed_disabled' });
    const catalog = await app.inject({ url: '/api/v1/standard-plugins/packages' });
    expect(catalog.json().packages).toEqual(
      expect.arrayContaining([expect.objectContaining({ name })])
    );
    expect((await registry()).json().entries).toEqual([
      {
        kind: 'connection',
        role: 'client',
        name,
        installationId: connector.installationId,
        packageKey: connector.packageKey,
        packageSource: expect.objectContaining({ digest: expect.stringMatching(/^sha256:/) }),
        standaloneMcp: true,
        componentId: expect.any(String),
        serverOrigin: 'https://example.com',
        connected: false
      }
    ]);
    expect(connector.installationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect((await create()).json().plugin).toEqual(connector);
    expect(
      (await create({ ...payload, mcpServers: { [name]: { url: 'https://other.example/mcp' } } }))
        .statusCode
    ).toBe(409);
    const snapshot = await service.inspect(original, connector.installationId);
    expect(snapshot.installation).toMatchObject({
      scopeKind: 'user',
      scopeId: original.subjectId,
      desiredState: 'disabled'
    });
    expect(snapshot.revision.components[0]).toMatchObject({
      kind: 'mcp-server',
      descriptor: { config: { type: 'streamable-http', url: endpoint } }
    });
    expect(
      (await app.inject({ url: '/api/v1/standard-plugins/custom-connectors' })).statusCode
    ).toBe(404);
    expect((await app.inject({ url })).json().stdioPrograms).toEqual(['reports']);
    const localName = '本机报表';
    const program = { type: 'stdio', command: 'reports', args: ['--scope', 'read only', ''] };
    const local = { mcpServers: { [localName]: program }, idempotencyKey: 'local-1' };
    for (const command of ['/bin/sh', 'node', 'reports --shell', './unregistered']) {
      expect(
        (await create({ ...local, mcpServers: { [localName]: { ...program, command } } }))
          .statusCode
      ).toBe(400);
    }
    for (const args of ['--run', [123], ['invalid\0argument'], new Array(65).fill('a')]) {
      expect(
        (await create({ ...local, mcpServers: { [localName]: { ...program, args } } })).statusCode
      ).toBe(400);
    }
    const created = await app.inject({ method: 'POST', url, payload: local });
    expect(created.statusCode, created.body).toBe(200);
    const installation = created.json().plugin;
    const localSnapshot = await service.inspect(original, installation.installationId);
    expect(localSnapshot.installation).toMatchObject({
      scopeKind: 'user',
      scopeId: original.subjectId,
      desiredState: 'disabled'
    });
    expect(localSnapshot.revision.components).toMatchObject([
      {
        kind: 'mcp-server',
        descriptor: { config: { type: 'stdio', command: 'reports', args: program.args } }
      }
    ]);
    expect((await app.inject({ method: 'POST', url, payload: local })).json().plugin).toEqual(
      installation
    );
    expect(
      (await create({ ...local, mcpServers: { [localName]: { ...program, args: [] } } })).statusCode
    ).toBe(409);
    // Independent libraries share the lifecycle, but have an owner-only list.
    const library = {
      mcpServers: { 我的独立库: { url: endpoint } },
      integration: 'linkeemem',
      idempotencyKey: 'library-1'
    };
    const listLibraries = async () =>
      (await app.inject({ url: url + '?integration=linkeemem' })).json().connections;
    expect(await listLibraries()).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          payload: {
            ...library,
            mcpServers: { 我的独立库: { url: 'https://example.com/mcp?token=unsafe' } }
          }
        })
      ).statusCode
    ).toBe(400);
    const registered = await app.inject({ method: 'POST', url, payload: library });
    expect(registered.statusCode, registered.body).toBe(200);
    const independent = registered.json().plugin;
    expect((await app.inject({ method: 'POST', url, payload: library })).json().plugin).toEqual(
      independent
    );
    expect(independent.status).toBe('installed_disabled');
    expect(await listLibraries()).toEqual([
      {
        ...independent,
        serverOrigin: new URL(endpoint).origin,
        canBrowse: false,
        access: { sections: [], createExperience: false, saveSkill: false }
      }
    ]);
    expect(
      (await service.inspect(original, independent.installationId)).revision.components[0]?.id
    ).toBe('mcp:linkeemem');
    actor = { ...original, subjectId: newEntityId() };
    expect(await listLibraries()).toEqual([]);
    expect((await app.inject({ url })).json()).toEqual({ stdioPrograms: ['reports'] });
    await app.close();
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    service = await setup();
    app = Fastify();
    mount();
    actor = original;
    expect(await listLibraries()).toEqual([
      {
        ...independent,
        serverOrigin: new URL(endpoint).origin,
        canBrowse: false,
        access: { sections: [], createExperience: false, saveSkill: false }
      }
    ]);
    const librarySnapshot = await service.inspect(original, independent.installationId);
    await service.revoke(
      original,
      independent.installationId,
      librarySnapshot.installation.controlVersion,
      'Remove test library'
    );
    expect(await listLibraries()).toEqual([]);
    const offer = (await app.inject('/api/v1/standard-plugins/packages')).json().builtins[0];
    expect(offer).toMatchObject({
      key: 'memory',
      packageKey: 'linkeemem',
      localizedTags: { 'zh-CN': ['灵玑', '共享记忆'], en: ['LinkeeOS', 'Shared memory'] },
      contents: { skills: [{ key: 'skill:linkeemem', instruction: expect.stringMatching(/\S/) }] },
      components: [
        {
          id: 'skill:linkeemem',
          kind: 'agent-skill',
          displayName: { 'zh-CN': '灵玑众忆记忆使用指南', en: 'LinkeeMem memory guide' },
          localizedTags: {
            'zh-CN': ['记忆召回', '技能提炼'],
            en: ['Memory recall', 'Skill capture']
          }
        },
        {
          id: 'mcp:linkeemem',
          kind: 'mcp-server',
          displayName: { 'zh-CN': '灵玑众忆记忆服务', en: 'LinkeeMem memory service' },
          localizedTags: { 'zh-CN': ['记忆读写', '团队记忆'], en: ['Memory access', 'Team memory'] }
        }
      ]
    });
    const install = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/builtins/memory/install',
        payload: { idempotencyKey: 'install-linkeemem' }
      });
    const failedImport = vi
      .spyOn(service, 'importPackage')
      .mockRejectedValueOnce(new Error('storage unavailable'));
    const installFailure = await install();
    failedImport.mockRestore();
    expect(installFailure.statusCode).toBe(409);
    expect(installFailure.json().error.code).toBe('memory_install_failed');
    expect(await listLibraries()).toHaveLength(0);
    expect(starts).toBe(0);
    failure = 'engine';
    expect((await install()).json().error.code).toBe('memory_engine_failed');
    failure = 'listener';
    const startupFailure = await install();
    expect(startupFailure.statusCode).toBe(503);
    expect(startupFailure.json().error.code).toBe('memory_listener_failed');
    expect(await listLibraries()).toHaveLength(0);
    failure = undefined;
    const shipped = await install();
    expect(shipped.json().server.state).toBe('running');
    expect(shipped.statusCode, shipped.body).toBe(200);
    const { id: installationId, packageId } = shipped.json();
    const standardInstall = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/installations',
      payload: { packageId, scopeKind: 'user', idempotencyKey: 'standard-core-install' }
    });
    expect(standardInstall.json()).toMatchObject({
      id: installationId,
      server: { state: 'running' }
    });
    expect((await install()).json().id).toBe(installationId);
    expect(await listLibraries()).toEqual([]);
    expect(
      (await registry())
        .json()
        .entries.filter(
          (r: { serviceKey?: string; packageKey?: string }) =>
            r.serviceKey === 'keeco.memory' || r.packageKey === 'linkeemem'
        )
    ).toEqual([
      expect.objectContaining({ kind: 'embedded', role: 'server-and-client', name: 'LinkeeMem' })
    ]);
    actor = { ...original, subjectId: newEntityId() };
    expect(await listLibraries()).toEqual([]);
    actor = original;
    const withSkill = await app.inject({
      method: 'POST',
      url,
      payload: { ...library, includeSkill: true, idempotencyKey: 'full-library' }
    });
    expect(withSkill.statusCode).toBe(409);
    const alternate = await service.importPackage(
      original,
      configureLinkeeMemPlugin('linkeemem', 'Research library', 'https://research.example.org/mcp'),
      'import-research-library',
      offer.digest
    );
    const updates = await app.inject('/api/v1/standard-plugins/updates');
    expect(updates.json().packageKeys).toContain('linkeemem');
    const updatedCatalog = (await app.inject('/api/v1/standard-plugins/packages')).json();
    expect(updatedCatalog.builtins ?? []).not.toContainEqual(
      expect.objectContaining({ packageKey: 'linkeemem' })
    );
    expect(updatedCatalog.packages).toContainEqual(
      expect.objectContaining({
        packageId: alternate.packageId,
        name: { 'zh-CN': 'Research library', en: 'Research library' }
      })
    );
    expect((await service.inspect(original, installationId)).revision.digest).toBe(offer.digest);
    const restored = await service.inspect(original, connector.installationId);
    expect(restored.installation).toEqual(snapshot.installation);
    expect(restored.revision.digest).toBe(snapshot.revision.digest);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('accepts public discovery metadata and rejects malformed endpoints, secrets and duplicates', () => {
  const parse = (urls: string[]) =>
    configSchema.safeParse({
      mcp: { discovery: urls.map((url) => ({ name: 'LinkeeMem', url })) }
    }).success;
  expect(parse(['http://127.0.0.1:8080/mcp', 'https://memory.example.org/mcp'])).toBe(true);
  for (const url of [
    'invalid',
    'http://remote.example/mcp',
    'https://user:pass@memory.example/mcp',
    'https://memory.example/mcp?token=test',
    'https://memory.example/mcp#fragment'
  ])
    expect(parse([url])).toBe(false);
  expect(parse(['https://memory.example', 'https://memory.example/'])).toBe(false);
});
