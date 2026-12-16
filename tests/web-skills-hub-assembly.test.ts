import { describe, expect, it } from 'vitest';
import type { ArtifactService } from '@keeco/artifacts';
import { configSchema, type AppConfig } from '@keeco/config';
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

function assemble(overrides: { pool: Pool | null; withSkills?: boolean; full?: boolean }) {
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
  const assembly = assembleSkillsHub({
    pool: overrides.pool,
    config: testConfig,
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
    nativeBundles: [],
    accountBundles: [],
    feishuBundle: {} as never,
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
