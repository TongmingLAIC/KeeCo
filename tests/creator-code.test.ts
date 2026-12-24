import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import {
  creatorDigest,
  CreatorRegistry,
  CreatorService,
  MemoryCreatorStore,
  type CreatorContribution,
  type CreatorDomain
} from '@keeco/creator-runtime';
import { agentCreatorContribution } from '@keeco/agent-creator';
import { CreatorCodeArchive } from '../packages/execution-plane/src/creator-code.js';

const { version: zodVersion } = createRequire(import.meta.url)('zod/package.json') as {
  version: string;
};

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creator-code-'));
  directories.push(root);
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  return {
    root,
    artifacts,
    options: {
      artifacts,
      tenantId: newEntityId(),
      createdBy: newEntityId(),
      directory: join(root, 'retained'),
      root
    }
  };
}

async function packageFile(root: string, name: string, source: string, dependencies = {}) {
  const path = join(root, 'packages', name);
  await mkdir(join(path, 'dist'), { recursive: true });
  await writeFile(
    join(path, 'package.json'),
    JSON.stringify({
      name: '@keeco/' + name,
      version: '0.1.0',
      type: 'module',
      exports: { '.': { import: './dist/index.js' } },
      dependencies
    })
  );
  await writeFile(join(path, 'dist/index.js'), source);
}

describe('Creator retained executable closures', () => {
  it('recovers from a failed legacy upload receipt and reuses the verified retry on restart', async () => {
    const f = await fixture();
    const contribution: CreatorContribution = {
      pin: {
        plugin: '@keeco/agent-creator',
        version: '0.1.0',
        digest: creatorDigest('retry-fixture'),
        configDigest: creatorDigest({})
      },
      commands: [],
      capabilities: []
    };
    await packageFile(
      f.root,
      'agent-creator',
      `export function agentCreatorContribution() { return ${JSON.stringify(contribution)}; }`
    );
    const { firstPartyClosure } = await import('@keeco/plugins');
    const [code] = await firstPartyClosure(f.root, [contribution.pin.plugin]);
    const meta = new InMemoryArtifactMetaStore();
    const blobs = new InMemoryBlobStore();
    const artifacts = new ArtifactService(meta, blobs);
    vi.spyOn(blobs, 'commit').mockRejectedValueOnce(new Error('interrupted publication'));
    const key = `creator-code:${code!.digest}`;
    await expect(
      artifacts.put({
        tenantId: f.options.tenantId,
        createdBy: f.options.createdBy,
        name: 'creator-code',
        mediaType: 'application/octet-stream',
        idempotencyKey: key,
        expectedDigest: code!.digest,
        content: (async function* () {
          yield code!.bytes;
        })()
      })
    ).rejects.toThrow('interrupted publication');
    const failed = await meta.findByIdempotencyKey(f.options.tenantId, key);
    expect(failed?.status).toBe('failed');
    const options = { ...f.options, artifacts };
    const recovered = await new CreatorCodeArchive(options).retain(contribution);
    expect(recovered.pin.code!.artifacts[0]!.artifactId).not.toBe(failed!.id);
    const restarted = await new CreatorCodeArchive(options).retain(contribution);
    expect(restarted.pin).toEqual(recovered.pin);
    expect((await meta.get(f.options.tenantId, failed!.id))?.status).toBe('failed');
  });

  it('resumes an old task through archived strategy and domain after a fresh registry loads a new installation', async () => {
    const f = await fixture();
    const metadata: CreatorContribution = {
      pin: {
        plugin: '@keeco/agent-creator',
        version: '0.1.0',
        digest: creatorDigest('task-fixture'),
        configDigest: creatorDigest({})
      },
      commands: [],
      capabilities: []
    };
    const write = async (marker: string) =>
      packageFile(
        f.root,
        'agent-creator',
        `
      import { z } from 'zod';
      export function agentCreatorContribution() { return {
        pin: ${JSON.stringify(metadata.pin)},
        commands: [{name:'agent-creator',title:'fixture',description:'fixture',instruction:'fixture',capability:'agent.create'}],
        capabilities: [{id:'agent.create',schema:z.object({name:z.string()}),create(ctx,input){
          return ctx.save({kind:'agent',key:'agent',content:{name:input.name,strategy:'${marker}'},dependencies:[],examples:[]});
        }}]
      }; }
      export function createCreatorAgentDomain(host) { return {
        async save(input) { return {kind:'agent',entityId:input.previous?.entityId ?? host.id(),version:(input.previous?.version ?? 0)+1,
          name:input.content.name, summary:input.content.strategy + ':${marker}',digest:host.digest(input.content)}; }
      }; }
    `,
        { zod: zodVersion }
      );
    await write('old');
    const old = await new CreatorCodeArchive(f.options).retain(metadata);
    const store = new MemoryCreatorStore();
    const actor = {
      tenantId: f.options.tenantId,
      userId: f.options.createdBy,
      sessionId: newEntityId()
    };
    const runtime = (archive: CreatorCodeArchive, current: CreatorContribution) => {
      const registry = new CreatorRegistry();
      registry.register(current);
      registry.setRecovery(async (pin) => (await archive.load(pin)).contribution);
      const service = new CreatorService({
        registry,
        store,
        authorize: async () => {},
        domains: {} as never,
        resolveDomain: async (_kind, pin) => {
          const module = (await archive.load(pin)).module;
          return (module['createCreatorAgentDomain'] as (host: unknown) => CreatorDomain)({
            id: newEntityId,
            digest: creatorDigest
          });
        }
      });
      return { service, registry };
    };
    const original = await runtime(new CreatorCodeArchive(f.options), old).service.create(
      actor,
      'agent-creator',
      { name: 'original' },
      'old'
    );
    expect(original.artifacts[0]!.draft.summary).toBe('old:old');
    await write('new');
    const current = await new CreatorCodeArchive(f.options).retain(metadata);
    await rm(join(f.root, 'packages'), { recursive: true });
    const restarted = runtime(new CreatorCodeArchive(f.options), current);
    const revised = await restarted.service.revise(actor, original.id, original.version, {
      name: 'revised'
    });
    expect(revised.artifacts[0]!.draft.summary).toBe('old:old');
    expect(revised.artifacts[0]!.draft.entityId).toBe(original.artifacts[0]!.draft.entityId);
    expect(revised.pins).toEqual(original.pins);
    const fresh = await restarted.service.create(actor, 'agent-creator', { name: 'new' }, 'new');
    expect(fresh.artifacts[0]!.draft.summary).toBe('new:new');
    restarted.registry.setEnabled('@keeco/agent-creator', false);
    await expect(
      restarted.service.revise(actor, revised.id, revised.version, { name: 'blocked' })
    ).rejects.toThrow('creator_plugin_disabled');
    expect((await restarted.service.get(actor, revised.id)).version).toBe(revised.version);
  });
  it('recovers the original strategy, domain factory and first-party dependency after deployment replacement', async () => {
    const f = await fixture();
    const contribution: CreatorContribution = {
      pin: {
        plugin: '@keeco/agent-creator',
        version: '0.1.0',
        digest: creatorDigest('unchanged schema and prompt'),
        configDigest: creatorDigest({})
      },
      commands: [],
      capabilities: []
    };
    await packageFile(f.root, 'creator-test-dependency', 'export const value = "old-dependency";');
    const source = (marker: string) => `import { value } from '@keeco/creator-test-dependency';
      export function agentCreatorContribution() { return { ...${JSON.stringify(contribution)}, capabilities: [{ id: 'agent.create', create() { return '${marker}:' + value; } }] }; }
      export function createCreatorAgentDomain() { return { marker: '${marker}:' + value }; }`;
    await packageFile(f.root, 'agent-creator', source('old'), {
      '@keeco/creator-test-dependency': '0.1.0'
    });
    const old = await new CreatorCodeArchive(f.options).retain(contribution);
    await packageFile(f.root, 'creator-test-dependency', 'export const value = "new-dependency";');
    await packageFile(f.root, 'agent-creator', source('new'), {
      '@keeco/creator-test-dependency': '0.1.0'
    });
    const fresh = await new CreatorCodeArchive(f.options).retain(contribution);
    expect(fresh.pin.digest).not.toBe(old.pin.digest);
    await rm(join(f.root, 'packages'), { recursive: true });
    const restarted = new CreatorCodeArchive(f.options);
    const recovered = await restarted.load(old.pin);
    expect(await recovered.contribution.capabilities[0]!.create({} as never, {})).toBe(
      'old:old-dependency'
    );
    expect((recovered.module['createCreatorAgentDomain'] as () => unknown)()).toEqual({
      marker: 'old:old-dependency'
    });
    const current = await restarted.load(fresh.pin);
    expect(await current.contribution.capabilities[0]!.create({} as never, {})).toBe(
      'new:new-dependency'
    );
    expect(recovered.contribution.pin).toEqual(old.pin);
  });

  it('refuses forged closure metadata and corrupted retained bytes', async () => {
    const f = await fixture();
    const contribution: CreatorContribution = {
      pin: {
        plugin: '@keeco/agent-creator',
        version: '0.1.0',
        digest: creatorDigest('fixture'),
        configDigest: creatorDigest({})
      },
      commands: [],
      capabilities: []
    };
    await packageFile(
      f.root,
      'agent-creator',
      `export function agentCreatorContribution() { return ${JSON.stringify(contribution)}; }`
    );
    const saved = await new CreatorCodeArchive(f.options).retain(contribution);
    const forged = structuredClone(saved.pin);
    forged.code!.artifacts[0]!.digest = creatorDigest('different bytes');
    await expect(new CreatorCodeArchive(f.options).load(forged)).rejects.toThrow(
      'creator_code_digest_mismatch'
    );
    const open = f.artifacts.open.bind(f.artifacts);
    vi.spyOn(f.artifacts, 'open').mockImplementationOnce(async (...args) => {
      const actual = await open(...args);
      return {
        ...actual,
        stream: (async function* () {
          yield Buffer.from('corrupted');
        })()
      };
    });
    await expect(new CreatorCodeArchive(f.options).load(saved.pin)).rejects.toThrow();
  });

  it('can retain and import the real Agent Creator with its complete installed closure', async () => {
    const f = await fixture();
    const { root: _root, ...options } = f.options;
    const archive = new CreatorCodeArchive(options);
    const retained = await archive.retain(agentCreatorContribution());
    expect(
      retained.pin.code!.artifacts.some((entry) => entry.name === '@keeco/agent-platform')
    ).toBe(true);
    expect(
      retained.pin.code!.artifacts.some((entry) => entry.name === '@keeco/creator-runtime')
    ).toBe(true);
    expect(typeof (await archive.load(retained.pin)).module['createCreatorAgentDomain']).toBe(
      'function'
    );
  }, 60_000);
});

it('retains the actual Skill files with code and loads their instructions from the archived package', async () => {
  const { fileURLToPath } = await import('node:url');
  const { readFile } = await import('node:fs/promises');
  const { firstPartyCode, decodeCodeArchive } = await import('@keeco/plugins');
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const name of [
    'agent-creator',
    'skill-creator',
    'agent-optimizer',
    'skill-optimizer',
    'authoring-guidance'
  ]) {
    const code = await firstPartyCode(root, `@keeco/${name}`);
    const files = decodeCodeArchive(code.bytes);
    const skillPath =
      name === 'authoring-guidance'
        ? 'packages/authoring-guidance/skills/authoring-requirements/SKILL.md'
        : `packages/plugins/src/modules/authoring/${name}/skills/${name}/SKILL.md`;
    const skill = files.find((file) => file.path === skillPath);
    expect(skill?.bytes.toString('utf8')).toBe(await readFile(join(root, skillPath), 'utf8'));
  }
  const f = await fixture();
  const archive = new CreatorCodeArchive({ ...f.options, root });
  const retained = await archive.retain(agentCreatorContribution());
  expect(retained.commands[0]!.instruction).toContain('authoring-requirements@1.0.0');
  expect(retained.commands[0]!.instruction).toContain('没有可用模型时省略 modelId');
});
