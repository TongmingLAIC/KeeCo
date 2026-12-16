import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { lookupInstalledSkill } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import { hasSkillContext } from '@keeco/plugins/memory/portable';
import {
  readSkillOffers,
  shippedSkillDigest,
  shippedSkillInvocation,
  shippedSkillOffers
} from '@keeco/plugins/composition/skill-offers';
import { installedSkillCatalog } from '../apps/api/src/installed-skill-catalog.js';
import { createLocalSkillServices } from '../apps/api/src/local-skills.js';
import { installedSessionSkillProvider } from '../apps/api/src/session-skill-providers.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
import { skillAuthorityOf } from '@keeco/execution-plane';
import {
  activeSkillContexts,
  memorySkillContinuity
} from '../packages/plugins/src/composition/skill-context.js';
import { shippedSkillContexts } from '../packages/plugins/src/composition/skill-contexts.generated.js';
import { bindingOf, makeAuthority, submit } from './execution-binding/fixtures.js';

const workMethodsOffer = shippedSkillOffers.find((offer) => offer.key === 'work-methods')!;

it('loads only selected contexts and drops missing code without hiding access failures', async () => {
  const digest = shippedSkillDigest('work-methods', 'work-method-matching')!;
  const entry = shippedSkillContexts.find((source) => source.digest === digest)!;
  const load = vi.spyOn(entry, 'load');
  const resolve = (skillEntries: string[]) =>
    activeSkillContexts({ prompt: '分析经营方案', previous: [], skillEntries });
  try {
    expect(await resolve([])).toEqual([]);
    expect(await resolve([shippedSkillDigest('work-methods', 'decision-brief')!])).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'ERR_MODULE_NOT_FOUND' }));
    expect(await resolve([digest])).toEqual([]);
    const previous = { id: entry.id, version: entry.version, content: '{}' };
    expect(await memorySkillContinuity([digest], [previous])).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
    load.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(resolve([digest])).rejects.toThrow('denied');
  } finally {
    load.mockRestore();
  }
});

it('can start without optional skill bundles and rejects aliases outside the declared package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-skill-distribution-'));
  try {
    const file = pathToFileURL(join(root, 'package.json'));
    await writeFile(file, '{}');
    expect(readSkillOffers(file)).toEqual([]);
    const declare = (path: string) =>
      writeFile(file, JSON.stringify({ exports: { './skill-offers/absent': path } }));
    await declare('./src/modules/absent/keeco.yaml');
    expect(readSkillOffers(file)).toEqual([]);
    await declare('./src/modules/other/keeco.yaml');
    expect(() => readSkillOffers(file)).toThrow('Invalid skill offer path');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('pins invocation metadata to the shipped release, member and skill bytes', () => {
  const release = workMethodsOffer.agentPlugin;
  const id = 'skill:work-method-matching';
  const digest = shippedSkillDigest('work-methods', 'work-method-matching')!;
  const other = shippedSkillDigest('work-methods', 'customer-letter')!;
  expect(shippedSkillInvocation(release, id, digest)?.invocation).toEqual({
    user: true,
    model: false
  });
  expect(shippedSkillInvocation({ ...release, digest: other }, id, digest)).toBeUndefined();
  expect(shippedSkillInvocation(release, 'skill:customer-letter', digest)).toBeUndefined();
  expect(shippedSkillInvocation(release, id, other)).toBeUndefined();
});

it('enables work methods for explicit selection only by their installing user and fences revoked skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-method-offer-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const app = Fastify();
  try {
    await db.query(
      'CREATE TABLE agent_runs(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,status TEXT NOT NULL,binding TEXT)'
    );
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const actor = {
      tenantId: newEntityId(),
      subjectKind: 'user' as const,
      subjectId: newEntityId()
    };
    const owner = { tenantId: actor.tenantId, userId: actor.subjectId };
    const skills = await createLocalSkillServices(db, artifacts);
    const standard = new StandardPluginService(
      await openSqliteStandardPluginStore(db, async (id) => ({ kind: 'enterprise', id })),
      {
        artifacts,
        authority: { authorize: async (current) => current.tenantId === actor.tenantId },
        owners: { 'agent-skill': skills.owner }
      }
    );
    registerStandardPluginRoutes(app, {
      service: standard,
      resolveActor: () => actor,
      documents: artifacts,
      builtins: shippedSkillOffers
    });
    const catalog = (current: typeof owner) =>
      installedSkillCatalog(
        {
          standard,
          service: skills.service,
          standardSkillPublication: (tenantId, key) => skills.owner.publicationOf(tenantId, key)
        },
        current,
        null,
        true
      );
    const session = installedSessionSkillProvider(catalog, () => skills.service);
    const post = async (path: string, payload: { expectedControlVersion?: number } = {}) => {
      const reply = await app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/' + path,
        payload
      });
      expect(reply.statusCode, reply.body).toBe(200);
      return reply.json<{ id: string; controlVersion: number; observedState: string }>();
    };
    expect((await catalog(owner)).data).toEqual([]);
    const installed = await post('builtins/work-methods/install');
    expect(installed.observedState).toBe('installed_disabled');
    expect((await catalog(owner)).data.every((entry) => !entry.versions.length)).toBe(true);
    const url = 'installations/' + installed.id;
    const active = await post(url + '/enable', {
      expectedControlVersion: installed.controlVersion
    });
    const current = await catalog(owner);
    const available = await session(owner);
    expect((await catalog({ ...owner, userId: newEntityId() })).data).toEqual([]);
    expect(current.data).toHaveLength(4);
    for (const slug of [
      'decision-brief',
      'field-brief',
      'customer-letter',
      'work-method-matching'
    ]) {
      const entry = lookupInstalledSkill(current, slug, 'user')!;
      expect(entry).toMatchObject({
        origin: 'builtin',
        source: { kind: 'standard', packageKey: 'work-methods', slug },
        invocation: { user: true, model: false }
      });
      expect(lookupInstalledSkill(available, slug, 'user')?.versions).toEqual(entry.versions);
      expect(() => lookupInstalledSkill(available, slug, 'model')).toThrow(
        'skill_selection_unavailable'
      );
    }
    const selected = lookupInstalledSkill(available, 'work-method-matching', 'user')!.versions[0]!
      .selections;
    const scope = { tenantId: actor.tenantId, workspaceId: newEntityId() };
    const principal = {
      ...scope,
      subject: { kind: 'user' as const, id: actor.subjectId },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const adapter = skillAuthorityOf(skills.service, undefined, standard);
    const fixture = makeAuthority({ deps: () => ({ scope, skills: adapter }) });
    fixture.state.accounts.set(principal.subject.id, 'active');
    const binding = bindingOf(await submit(fixture, { principal, scope, skills: selected }));
    expect(binding.skills).toHaveLength(1);
    const matching = workMethodsOffer.agentPlugin.files.find(
      (file) => file.path === 'skills/work-method-matching/SKILL.md'
    )!;
    expect(binding.skills[0]).toMatchObject({
      ...selected[0],
      entryContentDigest: matching.digest,
      manifestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    const pin = binding.skills[0]!;
    expect(pin.revisionSourceDigest).toBe(pin.entryContentDigest);
    expect(pin.entryContentDigest).toBe(shippedSkillDigest('work-methods', 'work-method-matching'));
    expect(hasSkillContext([pin.entryContentDigest!])).toBe(true);
    expect(
      hasSkillContext(
        workMethodsOffer.agentPlugin.files
          .filter((file) => file.path.endsWith('/SKILL.md') && file !== matching)
          .map((file) => file.digest)
      )
    ).toBe(false);
    expect(await fixture.authority.instructionsFor(binding)).toMatchObject({ ok: true });
    await post(url + '/disable', { expectedControlVersion: active.controlVersion });
    expect((await session(owner)).data.every((entry) => !entry.versions.length)).toBe(true);
    expect(await fixture.authority.instructionsFor(binding)).toMatchObject({ ok: false });
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
