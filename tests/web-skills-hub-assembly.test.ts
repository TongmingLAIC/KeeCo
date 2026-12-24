import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactService } from '@keeco/artifacts';
import { configSchema, type AppConfig } from '@keeco/config';
import type { PublicNetwork } from '@keeco/plugins/composition/bindings/web.public-network';
import type { SkillService } from '@keeco/plugins/skills';
import type { SecretsBox } from '@keeco/secrets';
import type { createPool } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import { assembleSkillsHub } from '../apps/api/src/composition/web/skills-hub-assembly.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const run = async (text: string, params: unknown[] = []) => {
    queries.push({ text, params });
    return { rows: [] };
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
  return { pool, queries };
}

const testConfig: AppConfig = configSchema.parse({ logging: { level: 'silent' } });

function assemble(
  overrides: { pool: Pool | null; withSkills?: boolean; full?: boolean; config?: AppConfig },
  factory = assembleSkillsHub
) {
  const attachedSkillSources: unknown[] = [];
  const hooks: string[] = [];
  let sessionResolutions = 0;
  const runtime = {
    context: {
      pluginResources: {
        catalog: {},
        attachSkillSource: (source: unknown) => {
          attachedSkillSources.push(source);
        }
      },
      get: () => undefined
    }
  } as unknown as PlatformRuntime;
  const skills = overrides.withSkills || overrides.full ? ({} as SkillService) : null;
  const assembly = factory({
    pool: overrides.pool,
    config: overrides.config ?? testConfig,
    app: {
      addHook: (name: string) => {
        hooks.push(name);
      }
    } as unknown as FastifyInstance,
    runtime,
    skills,
    artifacts: overrides.full ? ({} as ArtifactService) : null,
    secretsBox: overrides.full ? ({} as SecretsBox) : null,
    authorizeSkill: (async () => true) as never,
    standardPlugins: null,
    standardSkillOwner: null,
    webBundles: [],
    standardMcpSession: () => {
      sessionResolutions += 1;
      return null;
    }
  });
  return {
    assembly,
    attachedSkillSources,
    hooks,
    sessionResolutions: () => sessionResolutions
  };
}

describe('assembleSkillsHub', () => {
  it('stays hub-less without a database but keeps the honest surface shape', () => {
    const { assembly, attachedSkillSources, hooks } = assemble({ pool: null });
    expect(assembly.skillPublications).toBeNull();
    expect(assembly.skillStoreSource).toBeNull();
    expect(assembly.skillHubCredentialWriter).toBeNull();
    expect(assembly.skillHubUseRecorder).toBeNull();
    expect(assembly.skillHubFor('tenant-1')).toBeNull();
    expect(assembly.skillHubTarget.clientType).toBe('web');
    expect(assembly.installedCatalogOptions.service).toBeNull();
    expect(assembly.installedCatalogOptions.acquisitionsFor?.('tenant-1')).toBeNull();
    expect(attachedSkillSources).toHaveLength(0);
    expect(hooks).toEqual(['onClose']);
  });

  it('publishes the skill store source once publications exist', () => {
    const { pool } = fakePool();
    const { assembly, attachedSkillSources } = assemble({ pool, withSkills: true });
    expect(assembly.skillPublications).not.toBeNull();
    expect(assembly.skillStoreSource).not.toBeNull();
    expect(attachedSkillSources).toEqual([assembly.skillStoreSource]);
    // The hub still refuses: no artifact plane, no byte authorization.
    expect(assembly.skillHubFor('tenant-1')).toBeNull();
  });

  it('serves per-tenant hub clients from the cache with every authority present', () => {
    const { pool } = fakePool();
    const { assembly, sessionResolutions } = assemble({ pool, full: true });
    const first = assembly.skillHubFor('tenant-1');
    expect(first).not.toBeNull();
    expect(assembly.skillHubFor('tenant-1')).toBe(first);
    expect(assembly.skillHubFor('tenant-2')).not.toBe(first);
    expect(assembly.skillHubCredentialWriter).not.toBeNull();
    expect(assembly.skillHubUseRecorder).not.toBeNull();
    // The standard MCP session resolves per memory-guide call, never at assembly.
    expect(sessionResolutions()).toBe(0);
  });
});

describe('optional Web skill providers', () => {
  afterEach(() => {
    vi.doUnmock('@keeco/plugins/composition/bindings/web.skills');
    vi.doUnmock('@keeco/plugins/composition/bindings/web.skill-hub');
    vi.doUnmock('@keeco/plugins/composition/bindings/web.skill-publication');
    vi.doUnmock('@keeco/plugins/composition/bindings/web.skill-source');
    vi.doUnmock('@keeco/plugins/composition/bindings/web.public-network');
  });

  async function load(config = testConfig) {
    vi.resetModules();
    const { assembleSkillsHub: factory } =
      await import('../apps/api/src/composition/web/skills-hub-assembly.js');
    const { pool, queries } = fakePool();
    return { ...assemble({ pool, full: true, config }, factory), queries };
  }

  it('does not open storage when the skills provider is absent', async () => {
    vi.doMock('@keeco/plugins/composition/bindings/web.skills', () => ({ default: [] }));
    vi.resetModules();
    const { openWebSkills } =
      await import('../apps/api/src/composition/web/skills-hub-assembly.js');
    const { pool, queries } = fakePool();
    expect(openWebSkills(pool, undefined)).toBeNull();
    expect(queries).toEqual([]);
  });

  it('retains configured order and the trusted publishing origin for linked sources', async () => {
    const { assembly } = await load(
      configSchema.parse({
        skillHub: {
          sources: [
            { key: 'reviewed', origin: 'https://reviewed.invalid' },
            {
              key: 'community',
              origin: 'https://linkee.ac.cn',
              publishOrigin: 'https://admin.linkee.ac.cn'
            }
          ]
        }
      })
    );
    expect(assembly.skillHubFor('tenant')?.client.listSources()).toMatchObject([
      { key: 'reviewed', origin: 'https://reviewed.invalid' },
      { key: 'community', publishOrigin: 'https://ops.linkee.ac.cn' }
    ]);
    expect(assembly.skillHubLinkedPublisher).toBe(true);
  });

  it('skips the entire hub, publication and network when no hub provider is installed', async () => {
    vi.doMock('@keeco/plugins/composition/bindings/web.skill-hub', () => ({ default: [] }));
    const { assembly, attachedSkillSources, hooks, queries } = await load();
    expect(assembly.skillHubFor('tenant')).toBeNull();
    expect(assembly.skillHubContributionStore).toBeNull();
    expect(assembly.skillHubCredentialWriter).toBeNull();
    expect(assembly.skillPublications).toBeNull();
    expect(assembly.installedCatalogOptions.service).not.toBeNull();
    expect(attachedSkillSources).toEqual([]);
    expect(hooks).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('keeps local publications without registering an unavailable store publisher', async () => {
    vi.doMock('@keeco/plugins/composition/bindings/web.skill-publication', () => ({ default: [] }));
    const { assembly, attachedSkillSources } = await load();
    expect(assembly.skillPublications).not.toBeNull();
    expect(assembly.skillStoreSource).toBeNull();
    expect(attachedSkillSources).toEqual([]);
  });

  it('does not substitute a generic token source for a removed linked publisher', async () => {
    vi.doMock('@keeco/plugins/composition/bindings/web.skill-source', async (original) => {
      const sources =
        await original<typeof import('@keeco/plugins/composition/bindings/web.skill-source')>();
      return {
        default: sources.default.filter(
          (provide) => !provide(testConfig).some((source) => source.linkedPublisher)
        )
      };
    });
    const { assembly, queries } = await load(
      configSchema.parse({
        skillHub: {
          sources: [
            {
              key: 'community',
              origin: 'https://community.invalid',
              publishOrigin: 'https://publish.invalid'
            },
            { key: 'reviewed', origin: 'https://reviewed.invalid' }
          ]
        }
      })
    );
    expect(assembly.skillHubLinkedPublisher).toBe(false);
    expect(
      assembly
        .skillHubFor('tenant')
        ?.client.listSources()
        .map((source) => source.key)
    ).toEqual(['reviewed']);
    await expect(
      assembly.skillHubCredentialWriter?.save('tenant', 'community', 'key')
    ).rejects.toMatchObject({ code: 'hub_source_not_configured' });
    expect(queries).toEqual([]);
  });

  it('refuses public downloads without an approved transport and preserves named sources', async () => {
    vi.doMock('@keeco/plugins/composition/bindings/web.public-network', () => ({ default: [] }));
    const { assembly, hooks } = await load();
    const client = assembly.skillHubFor('tenant')?.client;
    expect(client?.listSources()).toMatchObject([{ key: 'community' }]);
    expect(() => client?.publicSkills).toThrow('Public skill downloads are unavailable.');
    expect(hooks).toEqual([]);
  });

  it('uses replacement network and source providers with the tenant and HTTPS policy intact', async () => {
    const revalidate = vi.fn(async () => {});
    const request = vi.fn<PublicNetwork['request']>(async ({ authorizeUrl, url }) => {
      authorizeUrl(url);
      expect(() => authorizeUrl('http://redirect.invalid/')).toThrow(
        'Skill downloads require public HTTPS.'
      );
      return { statusCode: 200, body: Buffer.from('{"items":[]}'), revalidate };
    });
    vi.doMock('@keeco/plugins/composition/bindings/web.public-network', () => ({
      default: [
        {
          open: () => ({ request, close: async () => {} }),
          classify: () => undefined
        }
      ]
    }));
    vi.doMock('@keeco/plugins/composition/bindings/web.skill-source', () => ({
      default: [() => [{ key: 'replacement', origin: 'https://replacement.invalid' }]]
    }));
    const { assembly } = await load();
    const client = assembly.skillHubFor('tenant')?.client;
    expect(client?.listSources()).toEqual([
      { key: 'replacement', origin: 'https://replacement.invalid' }
    ]);
    await expect(client?.publicSkills.searchRepositories('test', 1)).resolves.toEqual([]);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant', allowTruncation: false, limit: 1024 * 1024 })
    );
    expect(revalidate).toHaveBeenCalledOnce();
  });
});
