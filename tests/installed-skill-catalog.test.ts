import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { InMemorySkillStore, SkillService } from '@keeco/skills';
import { linkeeMemOffer, previousLinkeeMemDigest } from '@keeco/plugins/memory/host/offer';
import { registerSkillRoutes } from '../apps/api/src/skill.js';
import {
  installedSkillCatalog,
  type InstalledCatalogOptions
} from '../apps/api/src/installed-skill-catalog.js';
import { skillTools } from '@keeco/plugins/skills';

const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
const owner = { owner: { kind: 'local-owner' as const, id: actor.ownerId } };
function fixture() {
  const hubSkill = newEntityId(),
    head = newEntityId(),
    older = newEntityId();
  const receipt = (revisionId: string, actualVersion: string, revoked = false) => ({
    record: {
      id: newEntityId(),
      localRevisionId: revisionId,
      sourceKey: 'public.https',
      remoteAssetId: 'https://github.com/obra/superpowers#brainstorming',
      actualVersion,
      publicationDigest: 'digest'
    },
    skill: {
      id: hubSkill,
      key: 'linkee.public',
      name: 'brainstorming',
      latestRevisionId: head,
      status: 'active'
    },
    revision: { id: revisionId, status: 'ready', revoked }
  });
  const receipts = [
    receipt(older, 'v1'),
    receipt(head, 'v2'),
    receipt(older, 'v1'),
    receipt(newEntityId(), 'withdrawn', true)
  ];
  const hub = { listInstalled: vi.fn(async () => receipts) };
  const installationId = newEntityId(),
    foreign = newEntityId(),
    pluginSkill = newEntityId(),
    revisionId = newEntityId(),
    packageId = newEntityId();
  const local = {
    installation: {
      id: installationId,
      tenantId: actor.tenantId,
      scopeKind: 'user',
      scopeId: actor.userId,
      observedState: 'active',
      desiredState: 'enabled'
    },
    control: {
      phase: 'idle',
      acquisitions: [
        { key: 'a', componentId: 'skill:check', packageId, resourceId: revisionId, released: false }
      ]
    },
    revision: {
      originalManifest: { name: 'Reports' },
      originalVersion: '1',
      components: [
        { id: 'skill:check', kind: 'agent-skill', name: 'check', descriptor: {}, assetPaths: [] }
      ],
      assets: [],
      packageKey: 'reports',
      packageId,
      digest: 'sha256:d'
    }
  };
  const standard = {
    listInstallations: vi.fn(async () => [
      local,
      {
        ...local,
        installation: {
          ...local.installation,
          id: newEntityId(),
          desiredState: 'disabled',
          observedState: 'installed_disabled'
        }
      },
      { ...local, installation: { ...local.installation, id: foreign, scopeId: 'another-user' } }
    ])
  };
  const legacyId = newEntityId(),
    legacyRev = newEntityId();
  const service = {
    listSkills: vi.fn(async () => [
      {
        id: legacyId,
        name: 'Legacy import',
        createdBy: actor.userId,
        key: 'github.example',
        status: 'active'
      }
    ]),
    listRevisions: vi.fn(async () => [
      {
        id: legacyRev,
        revisionNumber: 1,
        status: 'ready',
        revoked: false,
        importedSource: { sourceUrl: 'https://example.org/SKILL.md' }
      }
    ]),
    getRevision: vi.fn(async () => ({
      id: revisionId,
      skillId: pluginSkill,
      status: 'ready',
      revoked: false,
      revisionNumber: 1
    })),
    getSkill: vi.fn(async () => ({ id: pluginSkill, status: 'active' }))
  };
  const storeId = newEntityId(),
    itemId = newEntityId();
  const resource = {
    item: {
      id: itemId,
      kind: 'skill',
      name: 'Market pack',
      publisherName: 'Publisher',
      summary: '',
      owner: owner.owner
    },
    version: { label: 'v3' }
  };
  const selection = [1, 2].map(() => ({
    skillId: newEntityId(),
    revisionId: newEntityId(),
    storeInstallationId: storeId,
    storeInstallationRevisionId: newEntityId()
  }));
  const installed = {
    id: storeId,
    itemId,
    admissionOpen: true,
    desiredState: 'enabled',
    realizationState: 'ready',
    owner: owner.owner
  };
  const management = {
    resolveOwner: vi.fn(async () => owner.owner),
    listInstallations: vi.fn(async () => [installed]),
    installation: vi.fn(async () => ({
      installation: installed,
      actions: { useInSessionAvailable: true },
      resource
    })),
    sessionSelection: vi.fn(async () => ({ skills: selection }))
  };
  const options = {
    service,
    standard,
    standardSkillPublication: vi.fn(async () => 'proof'),
    resourceManagement: () => management,
    acquisitionsFor: () => hub
  } as unknown as InstalledCatalogOptions;
  return {
    options,
    hub,
    head,
    older,
    hubSkill,
    foreign,
    standard,
    management,
    selection,
    storeId,
    legacyRev
  };
}
describe('installed skill catalog', () => {
  it('replaces only shipped guide revisions with a live grant and isolates provider failure', async () => {
    const revision = { ...linkeeMemOffer.agentPlugin, packageId: newEntityId() };
    const installation = {
      id: newEntityId(),
      tenantId: actor.tenantId,
      scopeKind: 'user',
      scopeId: actor.userId,
      desiredState: 'enabled',
      observedState: 'active',
      controlVersion: 1
    };
    const rows = async () => [
      { installation, revision, control: { phase: 'idle', acquisitions: [] } }
    ];
    const component = {
      installationId: installation.id,
      packageKey: revision.packageKey,
      componentId: 'mcp:linkeemem',
      packageDigest: revision.digest,
      controlVersion: 1,
      tools: [{ name: 'memory_recall' }]
    };
    const availableComponents = vi.fn(async () => [component]);
    const session = vi.fn(() => ({
      workspaceId: newEntityId(),
      service: { installationContext: rows },
      owner: { availableComponents }
    }));
    const options = {
      service: new SkillService(new InMemorySkillStore()),
      standard: { listInstallations: rows },
      guideHost: { source: 'http-session', session }
    } as unknown as InstalledCatalogOptions;
    const read = (allow = true) => installedSkillCatalog(options, actor, owner, allow);
    const kinds = async () => (await read()).data.map((entry) => entry.source.kind);
    expect((await read(false)).data).toEqual([]);
    expect(session).not.toHaveBeenCalled();
    expect(await kinds()).toEqual(['builtin']);
    revision.digest = previousLinkeeMemDigest;
    expect(await kinds()).toEqual(['standard']);
    component.packageDigest = revision.digest;
    expect(await kinds()).toEqual(['builtin']);
    revision.digest = component.packageDigest = 'sha256:' + 'f'.repeat(64);
    expect(await kinds()).toEqual(['standard', 'builtin']);
    availableComponents.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await read()).toMatchObject({
      data: [{ source: { kind: 'standard' } }],
      unavailable: ['builtin']
    });
  });
  it('exposes the same scoped versions on the authenticated HTTP route and the model tool', async () => {
    const f = fixture(),
      app = Fastify();
    app.decorateRequest('localActor', null);
    app.addHook('onRequest', async (req) => {
      if (req.headers.authorization === 'test') req.localActor = actor;
    });
    registerSkillRoutes(app, {
      ...f.options,
      authorize: async () => true,
      resolveActor: (req) => req.localActor
    });
    try {
      expect((await app.inject('/api/v1/skill/installed')).statusCode).toBe(401);
      const response = await app.inject({
        url: '/api/v1/skill/installed',
        headers: { authorization: 'test' }
      });
      expect(response.statusCode).toBe(200);
      const catalog = response.json<Awaited<ReturnType<typeof installedSkillCatalog>>>();
      expect(catalog.unavailable).toEqual([]);
      expect(catalog.data).toHaveLength(5);
      expect(catalog.data.map((s) => s.source.kind).sort()).toEqual([
        'community',
        'imported',
        'published',
        'standard',
        'standard'
      ]);
      // The host names the origin from its records: hub and public imports are the
      // community, while a package installed here and my own publication are the user's.
      expect(catalog.data.map((s) => s.source.kind + ':' + s.origin).sort()).toEqual([
        'community:community',
        'imported:community',
        'published:user',
        'standard:user',
        'standard:user'
      ]);
      expect(catalog.data.find((s) => s.state === 'installed_disabled')?.versions).toEqual([]);
      expect(
        catalog.data.find((s) => s.source.kind === 'published')?.versions[0]?.selections
      ).toEqual(f.selection);
      expect(
        catalog.data.find((s) => s.source.kind === 'imported')?.versions[0]?.selections[0]
          ?.revisionId
      ).toBe(f.legacyRev);
      expect(JSON.stringify(catalog)).not.toContain(f.foreign);
      const external = catalog.data.find((e) => e.skillId === f.hubSkill)!;
      expect(external.versions.map((v) => v.selections[0]?.revisionId)).toEqual([f.head, f.older]);
      const tool = skillTools({
        installedSkillCatalog: async () => installedSkillCatalog(f.options, actor, owner, true)
      }).find((t) => t.id === 'skill.list_installed')!;
      expect(await tool.run({ query: 'obra/superpowers' }, {} as never)).toMatchObject({
        total: 1,
        skills: [{ skillId: f.hubSkill, versions: external.versions }]
      });
      expect(f.management.resolveOwner).toHaveBeenCalledWith(owner);
      expect(f.hub.listInstalled).toHaveBeenCalledWith(actor.tenantId);
    } finally {
      await app.close();
    }
  });
  it('keeps the other sources on a source failure and never exposes a foreign market pin or unauthorized plugin', async () => {
    const f = fixture();
    f.management.sessionSelection.mockResolvedValue({
      skills: f.selection.map((s) => ({ ...s, storeInstallationId: newEntityId() }))
    });
    const result = await installedSkillCatalog(f.options, actor, owner, false);
    expect(result.unavailable).toEqual(['published']);
    expect(result.data.map((s) => s.source.kind)).toEqual(['community', 'imported']);
    expect(f.standard.listInstallations).not.toHaveBeenCalled();
  });

  it('stops dequeuing remaining standard member lookups after a worker fails', async () => {
    const f = fixture();
    const pkgId = newEntityId();
    const members = Array.from({ length: 20 }, (_, i) => ({
      id: `skill:s${i}`,
      kind: 'agent-skill' as const,
      name: `s${i}`,
      descriptor: {},
      assetPaths: []
    }));
    const acquisitions = members.map((m, i) => ({
      key: `k${i}`,
      componentId: m.id,
      packageId: pkgId,
      resourceId: newEntityId(),
      released: false
    }));
    (f.standard.listInstallations as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      {
        installation: {
          id: newEntityId(),
          tenantId: actor.tenantId,
          scopeKind: 'user',
          scopeId: actor.userId,
          observedState: 'active',
          desiredState: 'enabled'
        },
        control: { phase: 'idle', acquisitions },
        revision: {
          originalManifest: { name: 'Many Skills' },
          originalVersion: '1',
          components: members,
          assets: [],
          packageKey: 'many-skills',
          packageId: pkgId,
          digest: 'sha256:' + 'f'.repeat(64)
        }
      }
    ]);
    let calls = 0;
    const inFlight: Promise<unknown>[] = [];
    (f.options.service!.getRevision as ReturnType<typeof vi.fn>).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('boom'));
      const task = new Promise((resolve) => setTimeout(resolve, 10)).then(() => ({
        id: newEntityId(),
        skillId: newEntityId(),
        status: 'ready',
        revoked: false,
        revisionNumber: 1
      }));
      inFlight.push(task);
      return task;
    });
    const catalog = await installedSkillCatalog(f.options, actor, owner, true);
    expect(catalog.unavailable).toContain('standard');
    for (let i = 0; i < inFlight.length; i = inFlight.length) {
      await Promise.allSettled(inFlight.slice(i));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(calls).toBeLessThanOrEqual(8);
  });
});
