import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import * as contracts from '@keeco/contracts';
import { SkillService, openSqliteSkillStore, SkillPublicationService } from '@keeco/skills';
import {
  pluginResourceRegistration,
  openComposition,
  sqliteOwnerRegistration
} from '@keeco/plugins/composition';
import { SkillPublicationSource } from '@keeco/plugins/composition/bindings/skill.publication';
import { registerPluginResourceRoutes } from '../apps/api/src/plugin-resources.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

async function fixture(composed = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-store-selection-'));
  const context = new Context();
  const composition = openComposition(context, [
    { id: 'db', name: '@keeco/storage-sqlite' },
    { id: 'store', name: '@keeco/plugin-platform/resources' }
  ]);
  await composition.mount(sqliteOwnerRegistration(join(root, 'isolated.sqlite')));
  await composition.mount(pluginResourceRegistration({ sqlite: true }));
  const db = context.sqliteDatabase,
    store = context.pluginResources;
  const owner = { kind: 'local-owner' as const, id: newEntityId() },
    tenantId = newEntityId(),
    userId = newEntityId();
  const target = { kind: 'local-device' as const, host: 'desktop' as const, hostId: newEntityId() };
  const principal = {
    kind: 'local-owner' as const,
    ownerId: owner.id,
    deviceId: target.hostId,
    scope: { tenantId, userId },
    proof: {
      kind: 'loopback' as const,
      channel: 'trusted-host' as const,
      verifiedAt: new Date().toISOString()
    }
  };
  const skills = new SkillService(await openSqliteSkillStore(db));
  const source = new SkillPublicationSource(
    store.catalog,
    skills,
    new SkillPublicationService(skills, await openSqliteSkillPublicationStore(db)),
    {
      authorize: async (p) => p.kind === 'local-owner' && p.ownerId === owner.id,
      owner: async (creation) => creation.creator
    }
  );
  store.attachSkillSource!(source);
  const incarnation = newEntityId();
  const host = store.attachSkillHost!({
    owner,
    target,
    tenantId,
    authorize: async () => true,
    probe: async () => ({ service: skills, incarnation })
  });
  const skill = await skills.createNativeFromInstruction(principal, {
    tenantId,
    actor: userId,
    name: 'Review',
    instruction: 'Use exactly these native instructions.'
  });
  const included = composed
    ? await skills.createNativeFromInstruction(principal, {
        tenantId,
        actor: userId,
        name: 'Included',
        instruction: 'Keep the complete composition.'
      })
    : null;
  const includedPublication = included
    ? await source.publish({
        principal,
        owner,
        tenantId,
        revisionId: included.latestRevisionId!,
        idempotencyKey: 'publish-included',
        visibility: 'owner'
      })
    : null;
  const receipt = await source.publish({
    principal,
    owner,
    tenantId,
    revisionId: skill.latestRevisionId!,
    idempotencyKey: 'publish',
    visibility: 'owner',
    ...(includedPublication
      ? {
          composition: {
            contains: [
              {
                key: 'included',
                itemId: includedPublication.item.id,
                versionId: includedPublication.version.id
              }
            ]
          }
        }
      : {})
  });
  const plan = await store.management.createPlan(
    owner,
    {
      itemId: receipt.item.id,
      versionId: receipt.version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    },
    target
  );
  const committed = await store.management.commit(owner, plan.id, 'install');
  await host.tick();
  const app = Fastify();
  let requestingOwner = owner;
  registerPluginResourceRoutes(app, {
    service: store.management,
    principal: () => ({ owner: requestingOwner })
  });
  const url = `/api/v1/plugin-resources/installations/${committed.installation.id}`;
  return {
    db,
    store,
    host,
    source,
    owner,
    tenantId,
    skill,
    included,
    app,
    url,
    id: committed.installation.id,
    otherOwner: () => {
      requestingOwner = { ...owner, id: newEntityId() };
    },
    close: async () => {
      await db.query('PRAGMA query_only=OFF');
      await app.close();
      await composition.dispose();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('negotiates whole-group detail actions without writes or truncating the actual selection', async () => {
  const f = await fixture(true);
  try {
    const before = await f.store.installations.get(f.owner, f.id);
    await f.db.query('PRAGMA query_only=ON');
    for (const [query, available] of [
      ['', false],
      ['?maxSkills=1', false],
      ['?maxSkills=2', true],
      ['?maxSkills=8', true]
    ] as const) {
      const detail = await f.app.inject(`${f.url}${query}`);
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().actions.useInSessionAvailable).toBe(available);
      expect(detail.json().installation).toEqual(before);
    }
    const legacy = await f.app.inject({
      method: 'POST',
      url: `${f.url}/session-selection`,
      payload: {}
    });
    expect(legacy.statusCode, legacy.body).toBe(409);
    const whole = await f.app.inject({
      method: 'POST',
      url: `${f.url}/session-selection`,
      payload: { maxSkills: 2 }
    });
    expect(whole.statusCode, whole.body).toBe(200);
    expect(whole.json().skills).toEqual(
      [f.skill, f.included!].map((skill) => ({
        skillId: skill.id,
        revisionId: skill.latestRevisionId,
        storeInstallationId: f.id,
        storeInstallationRevisionId: before!.effectiveRevisionId
      }))
    );
    expect(await f.store.installations.get(f.owner, f.id)).toEqual(before);
  } finally {
    await f.close();
  }
});

it('keeps capacity negotiation strict and rechecks the actual host and owner', async () => {
  const f = await fixture(true);
  try {
    for (const query of [
      'maxSkills=0',
      'maxSkills=9',
      'maxSkills=1.5',
      'maxSkills=bad',
      'maxSkills=',
      'maxSkills=1&maxSkills=8',
      'maxSkills=8&skillId=' + newEntityId()
    ]) {
      expect((await f.app.inject(`${f.url}?${query}`)).statusCode).toBe(400);
    }
    f.source.dispose();
    const available = await f.app.inject(`${f.url}?maxSkills=8`);
    expect(available.statusCode, available.body).toBe(200);
    expect(available.json().actions.useInSessionAvailable).toBe(true);
    await f.host.dispose();
    const stopped = await f.app.inject(`${f.url}?maxSkills=8`);
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(stopped.json().actions.useInSessionAvailable).toBe(false);
    f.otherOwner();
    expect((await f.app.inject(`${f.url}?maxSkills=8`)).statusCode).toBe(404);
  } finally {
    await f.close();
  }
});

it('resolves real installed skill references with SQLite writes forbidden, including the detail projection', async () => {
  const f = await fixture();
  try {
    await f.db.query('PRAGMA query_only=ON');
    const expected = {
      skillId: f.skill.id,
      revisionId: f.skill.latestRevisionId,
      storeInstallationId: f.id,
      storeInstallationRevisionId: (await f.store.installations.get(f.owner, f.id))!
        .effectiveRevisionId
    };
    expect(await f.host.resolveSelection(f.owner, f.id)).toEqual(expected);
    const response = await f.app.inject({
      method: 'POST',
      url: `${f.url}/session-selection`,
      payload: {}
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(contracts.appStoreSessionSelectionSchema.parse(response.json())).toEqual({
      skills: [expected]
    });
    const detail = await f.app.inject(f.url);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(contracts.appStoreInstallationDetailSchema.parse(detail.json())).toMatchObject({
      actions: { openAvailable: false, useInSessionAvailable: true }
    });
    expect(
      (
        await f.app.inject({
          method: 'POST',
          url: `${f.url}/session-selection`,
          payload: { skillId: newEntityId() }
        })
      ).statusCode
    ).toBe(400);
  } finally {
    await f.close();
  }
});

it('retains installed selections while publication is offline and refuses a stopped host or other owner', async () => {
  const f = await fixture();
  try {
    f.source.dispose();
    expect((await f.app.inject(f.url)).json()).toMatchObject({
      actions: { useInSessionAvailable: true }
    });
    expect(
      (await f.app.inject({ method: 'POST', url: `${f.url}/session-selection`, payload: {} }))
        .statusCode
    ).toBe(200);
    await f.host.dispose();
    const detail = await f.app.inject(f.url);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ actions: { useInSessionAvailable: false } });
    expect(
      (await f.app.inject({ method: 'POST', url: `${f.url}/session-selection`, payload: {} }))
        .statusCode
    ).toBe(503);
    f.otherOwner();
    expect(
      (await f.app.inject({ method: 'POST', url: `${f.url}/session-selection`, payload: {} }))
        .statusCode
    ).toBe(404);
    expect((await f.app.inject(f.url)).statusCode).toBe(404);
  } finally {
    await f.close();
  }
});

it('accepts only complete exclusive Agent references and strictly typed consumer capability', () => {
  const agentId = newEntityId(),
    agentInstallationId = newEntityId();
  const agent = { agentId, agentInstallationId, skills: [] };
  expect(contracts.appStoreSessionSelectionSchema.parse(agent)).toEqual(agent);
  for (const invalid of [
    { skills: [] },
    { agentId, skills: [] },
    { agentInstallationId, skills: [] },
    {
      ...agent,
      skills: [
        { skillId: newEntityId(), revisionId: newEntityId(), storeInstallationId: newEntityId() }
      ]
    }
  ])
    expect(contracts.appStoreSessionSelectionSchema.safeParse(invalid).success).toBe(false);
  expect(
    contracts.appStoreSessionSelectionInputSchema.safeParse({ allowAgent: 'false' }).success
  ).toBe(false);
  expect(contracts.appStoreInstallationQuerySchema.parse({ allowAgent: 'false' })).toEqual({
    allowAgent: false
  });
  expect(contracts.appStoreInstallationQuerySchema.parse({ allowAgent: 'true' })).toEqual({
    allowAgent: true
  });
  expect(contracts.appStoreInstallationQuerySchema.safeParse({ allowAgent: 'yes' }).success).toBe(
    false
  );
});
