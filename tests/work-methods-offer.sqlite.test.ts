import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { lookupInstalledSkill } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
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
import { makeAuthority, submit } from './execution-binding/fixtures.js';

const workMethodsOffer = shippedSkillOffers.find((offer) => offer.key === 'work-methods')!;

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
  const id = 'skill:decision-brief';
  const digest = shippedSkillDigest('work-methods', 'decision-brief')!;
  const other = shippedSkillDigest('work-methods', 'customer-letter')!;
  expect(shippedSkillInvocation(release, id, digest)?.invocation).toEqual({
    user: true,
    model: true
  });
  expect(shippedSkillInvocation({ ...release, digest: other }, id, digest)).toBeUndefined();
  expect(shippedSkillInvocation(release, 'skill:customer-letter', digest)).toBeUndefined();
  expect(shippedSkillInvocation(release, id, other)).toBeUndefined();
});

it('keeps work methods under their plugin and withdraws the installed revisions on disable', async () => {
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
    expect(current.data).toHaveLength(3);
    const member = (slug: string) =>
      current.data.find(({ source }) => source.kind === 'standard' && source.slug === slug)!;
    for (const slug of ['decision-brief', 'field-brief', 'customer-letter']) {
      const entry = member(slug);
      expect(entry).toMatchObject({
        origin: 'builtin',
        source: { packageKey: 'work-methods', standalone: false },
        invocation: { user: false, model: true }
      });
      expect(entry.versions[0]?.selections).toHaveLength(1);
      for (const rows of [current, available])
        expect(() => lookupInstalledSkill(rows, slug, 'user')).toThrow(
          'skill_selection_unavailable'
        );
      expect(lookupInstalledSkill(available, slug, 'model')?.versions).toEqual(entry.versions);
    }
    const selected = member('decision-brief').versions[0]!.selections;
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
    expect(await submit(fixture, { principal, scope, skills: selected })).toMatchObject({
      ok: false,
      reason: 'skill_selection_unauthorized'
    });
    const { skillId, revisionId } = selected[0]!;
    const revision = await adapter.getRevision(actor.tenantId, revisionId);
    const shipped = workMethodsOffer.agentPlugin.files.find(
      (file) => file.path === 'skills/decision-brief/SKILL.md'
    )!;
    expect(revision).toMatchObject({
      skillId,
      sourceDigest: shipped.digest,
      entryContentDigest: shipped.digest,
      manifestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    const authorize = () => standard.authorizeSkillRevision(actor, scope.workspaceId, revisionId);
    expect(await authorize()).toMatchObject({ installationId: installed.id });
    await post(url + '/disable', { expectedControlVersion: active.controlVersion });
    expect((await session(owner)).data.every((entry) => !entry.versions.length)).toBe(true);
    await expect(authorize()).rejects.toThrow();
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
