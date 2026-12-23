import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { skillTools } from '@keeco/plugins/skills';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { artifactsSkillAccess } from '@keeco/execution-plane';
import {
  SkillHubClient,
  SkillHubError,
  SkillService,
  openSqliteSkillStore,
  SkillPublicationService,
  SkillHubAcquisitionService,
  hubArchiveDigest,
  communityI18n,
  hubCompatibility,
  hubVersionIsNewer,
  exportCommunitySkill
} from '@keeco/skills';
import { zipFromParts } from '../packages/office-kernel/src/zip.js';
import { registerSkillRoutes } from '../apps/api/src/skill.js';
import {
  openSqliteHubContributionStore,
  openSqliteSkillHubStore,
  openSqliteSkillPublicationStore
} from './helpers/local-stores.js';

describe('community Skill adapter', () => {
  it('uses trusted platform parameters for agent search and exposes only human-reviewed installation', async () => {
    const tenantId = newEntityId(),
      userId = newEntityId(),
      assetId = newEntityId(),
      acquisitionId = newEntityId();
    const searchMcp = vi.fn(async () => ({ items: [], total: 0 }));
    const confirm = vi.fn();
    const preview = vi.fn(async () => ({
      record: {
        id: acquisitionId,
        sourceKey: 'community',
        remoteAssetId: assetId,
        actualVersion: '1.2.0',
        installable: true,
        findings: []
      }
    }));
    const contributions = skillTools({
      skillHub: async () =>
        ({
          target: { operatingSystem: 'darwin', clientType: 'desktop' },
          client: {
            listSources: () => [{ key: 'community' }],
            searchMcp,
            publicSkills: { searchRepositories: vi.fn(async () => []) }
          },
          acquisitions: { listInstalled: async () => [], preview, confirm }
        }) as never
    });
    const sessionId = newEntityId();
    const run = {
      input: {
        principal: { tenantId, subject: { kind: 'user', id: userId } },
        sessionContext: { sessionId }
      }
    } as never;
    const search = contributions.find((tool) => tool.id === 'skill-hub.search')!;
    expect(search.schema.safeParse({ query: 'writer', operatingSystem: 'linux' }).success).toBe(
      false
    );
    await search.run({ query: 'writer' }, run);
    expect(searchMcp).toHaveBeenCalledWith(
      'community',
      expect.objectContaining({
        target: { operatingSystem: 'darwin', clientType: 'desktop' },
        queryInfo: 'writer'
      }),
      undefined
    );
    const request = contributions.find((tool) => tool.id === 'skill-hub.request_install')!;
    expect(
      await request.run({ sourceKey: 'community', remoteAssetId: assetId, version: '1.2.0' }, run)
    ).toMatchObject({
      installed: false,
      status: 'awaiting_human_installation',
      acquisitionId,
      reviewUrl: `/session/${sessionId}?skillAcquisition=${acquisitionId}`
    });
    expect(preview).toHaveBeenCalledWith({
      tenantId,
      actorUserId: userId,
      sourceKey: 'community',
      remoteAssetId: assetId,
      version: '1.2.0'
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(contributions.map((tool) => tool.id)).toEqual([
      'skill-hub.search',
      'skill-hub.request_install'
    ]);
  });

  it('reports a refused installation without a review link and preserves transient failures', async () => {
    const previewPublic = vi.fn();
    const request = skillTools({
      skillHub: async () => ({ acquisitions: { previewPublic } }) as never
    }).find((tool) => tool.id === 'skill-hub.request_install')!;
    const run = {
      input: {
        principal: { tenantId: newEntityId(), subject: { kind: 'user', id: newEntityId() } },
        sessionContext: { sessionId: newEntityId() }
      }
    } as never;
    const input = {
      url: `https://linkee.ac.cn/api/skills/package?id=${newEntityId()}&version=1.0.2`
    };
    for (const code of [
      'hub_redirect_refused',
      'hub_incompatible_platform',
      'hub_invalid_request'
    ] as const) {
      previewPublic.mockRejectedValueOnce(new SkillHubError(code, 'Reason from the host'));
      const result = await request.run(input, run);
      expect(result).toMatchObject({
        status: 'installation_refused',
        installed: false,
        installable: false,
        code,
        message: 'Reason from the host',
        retriable: false,
        guidance: expect.stringContaining('stop')
      });
      expect(result).not.toHaveProperty('reviewUrl');
    }
    previewPublic.mockResolvedValueOnce([
      {
        record: {
          installable: false,
          findings: [{ severity: 'blocking', code: 'entry_too_large', message: 'Entry too large' }]
        }
      }
    ]);
    expect(await request.run(input, run)).toMatchObject({
      status: 'installation_refused',
      code: 'entry_too_large'
    });
    const timeout = new SkillHubError('hub_timeout', 'Timed out');
    previewPublic.mockRejectedValueOnce(timeout);
    await expect(request.run(input, run)).rejects.toBe(timeout);
  });

  it('converts translations independently of install slugs and refuses optimistic platform/version guesses', async () => {
    expect(
      communityI18n({
        defaultLocale: 'zh-CN',
        translations: { en: { name: 'Writer', tags: ['Writing'] } }
      })?.translations.en
    ).toEqual({ name: 'Writer', 'tags.0': 'Writing' });
    expect(hubCompatibility({}, { operatingSystem: 'darwin', clientType: 'desktop' })).toBe(
      'unknown'
    );
    expect(
      hubCompatibility(
        { operatingSystems: ['win32'] },
        { operatingSystem: 'darwin', clientType: 'desktop' }
      )
    ).toBe('incompatible');
    expect(hubVersionIsNewer('1.10.0', '1.9.0')).toBe(true);
    expect(hubVersionIsNewer('1.0.0', '1.0.0-beta.10')).toBe(true);
    expect(hubVersionIsNewer('1.0.0-beta.2', '1.0.0-beta.10')).toBe(false);
    expect(hubVersionIsNewer('latest', '1.0.0')).toBe(false);
    let body: unknown;
    const client = new SkillHubClient({
      sources: [{ key: 'community', origin: 'https://hub.example' }],
      credentials: { resolveApiKey: async () => null },
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: async (_url, init) => {
        body = JSON.parse(String(init.body));
        return Response.json({
          code: { code: '0000' },
          bo: {
            current: 1,
            total: 1,
            rows: [
              {
                id: newEntityId(),
                key: 'writer',
                assetName: '写作',
                assetNameEn: 'skill.author.writer'
              }
            ]
          }
        });
      }
    });
    const excluded = newEntityId();
    const page = await client.search('community', {
      target: { operatingSystem: 'darwin', clientType: 'desktop' },
      excludeAssetIds: [excluded]
    });
    expect(body).toMatchObject({
      bo: { operatingSystem: 'darwin', clientType: 'desktop', excludeAssetIds: [excluded] }
    });
    expect(page.items[0]?.i18n?.translations.en).toBeUndefined();
    expect(page.items[0]?.key).toBe('writer');
  });

  it('persists install receipts across restart, updates one skill, exports all bytes and reinstalls after uninstall', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-community-skill-'));
    let db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
    const app = Fastify();
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const tenantId = newEntityId(),
      actorUserId = newEntityId(),
      remoteAssetId = newEntityId();
    const compatibility = {
      operatingSystems: ['darwin'] as const,
      clientTypes: ['desktop'] as const
    };
    let latest = '1.0.0';
    const body = '# Original\n\nKeep 中文 and exact body.\n';
    const script = Buffer.from('console.log("hello 中文");\n');
    const entry = (version: string) =>
      `---\nname: original-name\ndescription: Original skill\nversion: ${version}\n---\n${body}`;
    const archive = (version: string) =>
      zipFromParts({
        'community.forked-name/SKILL.md': Buffer.from(entry(version)),
        'community.forked-name/scripts/main.js': script
      });
    const client = new SkillHubClient({
      sources: [{ key: 'community', origin: 'https://hub.example' }],
      credentials: { resolveApiKey: async () => null },
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: async (url) => {
        const request = new URL(url),
          version = request.searchParams.get('version') ?? latest;
        if (request.pathname.endsWith('/filesystem'))
          return Response.json({
            version,
            entryPath: 'community.forked-name',
            compatibility,
            files: [],
            download: {
              kind: 'archive',
              url: '/api/skills/package',
              digest: hubArchiveDigest(archive(version)),
              bytes: archive(version).length
            }
          });
        if (request.pathname.endsWith('/detail'))
          return Response.json({
            id: remoteAssetId,
            name: 'Original',
            latestVersion: latest,
            compatibility,
            versions: [{ version: latest, packageAvailable: true }]
          });
        return new Response(new Uint8Array(archive(version)), {
          headers: { 'X-Skill-Version': version }
        });
      }
    });
    const open = async () => {
      const skills = new SkillService(
        await openSqliteSkillStore(db),
        undefined,
        artifactsSkillAccess(artifacts)
      );
      const hub = new SkillHubAcquisitionService(
        client,
        skills,
        artifacts,
        new SkillPublicationService(skills, await openSqliteSkillPublicationStore(db)),
        await openSqliteSkillHubStore(db),
        { target: { operatingSystem: 'darwin', clientType: 'desktop' } }
      );
      return { skills, hub };
    };
    try {
      let { skills, hub } = await open();
      const preview = await hub.preview({
        tenantId,
        actorUserId,
        sourceKey: 'community',
        remoteAssetId,
        version: latest
      });
      expect(preview.record.installable).toBe(true);
      await expect(
        hub.confirm({ tenantId, actorUserId: newEntityId(), acquisitionId: preview.record.id })
      ).rejects.toThrow();
      const installed = await hub.confirm({
        tenantId,
        actorUserId,
        acquisitionId: preview.record.id
      });
      await db.close();
      db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
      ({ skills, hub } = await open());
      expect((await hub.listInstalled(tenantId))[0]?.record.localSkillId).toBe(
        installed.localSkillId
      );
      expect(await hub.listInstalled(newEntityId())).toEqual([]);
      latest = '1.1.0';
      expect((await hub.checkUpdates(tenantId))[0]?.updateAvailable).toBe(true);
      const update = await hub.preview({
        tenantId,
        actorUserId,
        sourceKey: 'community',
        remoteAssetId,
        version: latest
      });
      const upgraded = await hub.confirm({
        tenantId,
        actorUserId,
        acquisitionId: update.record.id
      });
      expect(upgraded.localSkillId).toBe(installed.localSkillId);
      expect(upgraded.localRevisionId).not.toBe(installed.localRevisionId);
      registerSkillRoutes(app, {
        service: skills,
        acquisitionsFor: () => hub,
        authorize: async () => true,
        resolveActor: (request) =>
          request.headers.authorization === 'test' ? { tenantId, userId: actorUserId } : null
      });
      const documentPath = (acquisitionId: string, revisionId: string) =>
        '/api/v1/skill/installed/document?' +
        new URLSearchParams({ skillId: installed.localSkillId!, revisionId, acquisitionId });
      const oldDocument = documentPath(installed.id, installed.localRevisionId!);
      const headers = { authorization: 'test' };
      expect((await app.inject(oldDocument)).statusCode).toBe(401);
      const document = await app.inject({ url: oldDocument, headers });
      expect(document.statusCode).toBe(200);
      expect(document.json().content).toContain('version: 1.0.0');
      expect(document.json().content).toContain(body);
      expect(
        (await app.inject({ url: documentPath(upgraded.id, installed.localRevisionId!), headers }))
          .statusCode
      ).toBe(404);
      expect(await hub.checkUpdates(tenantId)).toEqual([
        expect.objectContaining({ installedVersion: latest, updateAvailable: false })
      ]);
      const exported = await exportCommunitySkill({
        skills,
        artifacts: artifactsSkillAccess(artifacts),
        tenantId,
        skillId: installed.localSkillId!,
        revisionId: upgraded.localRevisionId!,
        slug: 'my.fork',
        version: '2.0.0'
      });
      expect(
        Buffer.from(
          exported.files.find((file) => file.path === 'scripts/main.js')!.contentBase64,
          'base64'
        )
      ).toEqual(script);
      expect(Buffer.from(exported.files[0]!.contentBase64, 'base64').toString()).toContain(
        `---\n${body}`
      );
      await hub.uninstall(tenantId, installed.localSkillId!);
      expect((await app.inject({ url: oldDocument, headers })).statusCode).toBe(404);
      expect((await skills.getSkill(tenantId, { id: installed.localSkillId! })).status).toBe(
        'archived'
      );
      const reinstallation = await hub.preview({
        tenantId,
        actorUserId,
        sourceKey: 'community',
        remoteAssetId,
        version: latest
      });
      await hub.confirm({ tenantId, actorUserId, acquisitionId: reinstallation.record.id });
      expect((await skills.getSkill(tenantId, { id: installed.localSkillId! })).status).toBe(
        'active'
      );
      const contributions = await openSqliteHubContributionStore(db);
      const receipt = await contributions.save({
        tenantId,
        accountId: actorUserId,
        sourceKey: 'community',
        skillId: installed.localSkillId!,
        communityUserId: newEntityId(),
        remoteAssetId,
        slug: 'my.fork',
        version: '2.0.0',
        reviewStatus: 'pending'
      });
      expect((await contributions.save({ ...receipt, version: '2.1.0' })).id).toBe(receipt.id);
      expect(
        await contributions.get(
          tenantId,
          newEntityId(),
          'community',
          installed.localSkillId!,
          receipt.communityUserId
        )
      ).toBeNull();
    } finally {
      await app.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
