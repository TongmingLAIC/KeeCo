import { accountWorld } from './helpers/account-world.js';

import { existsSync } from 'node:fs';

import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { newEntityId } from '@keeco/ids';

import { SqlSkillHubStore, type HubAcquisitionRecord } from '@keeco/skills';
import { postgresIsolatedEngine } from '@keeco/storage';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

// Actual composition-root wiring over an isolated schema. The stored receipt
// below is a controlled test fixture, not proof of a remote Hub installation.
describePg('local Skill Hub records without configured remote sources', () => {
  it('preserves installed pins, acquisition history and use facts independently of discovery', async () => {
    const {
      built,
      config,
      identity,
      accounts,
      pool: setup
    } = await accountWorld(cleanup, 'skill_hub_local', { skillHub: { sources: [] } });
    const admin = await identity.createUser({
      email: 'local-hub-test@example.com',
      displayName: 'Local Hub Test',
      password: 'local-hub-test-password',
      roles: ['system_admin']
    });
    const login = await accounts.login({
      email: admin.email,
      password: 'local-hub-test-password',
      ip: null,
      userAgent: null
    });
    if (!login) throw new Error('test login failed');
    const headers = { cookie: `${config.identity.cookieName}=${login.token}` };
    const read = (url: string) => built.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      built.app.inject({ method: 'POST', url, headers, payload });
    expect((await built.app.inject({ url: '/api/v1/skills/hub/installed' })).statusCode).toBe(401);
    const sources = await read('/api/v1/skills/hub/sources');
    // d7123f89d (and dev #169): an explicitly empty hub source list answers 404
    // honestly instead of 200 with an empty list.
    expect(sources.statusCode).toBe(404);
    expect(sources.json().error.code).toBe('hub_source_not_configured');
    const empty = await read('/api/v1/skills/hub/installed');
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ data: [] });

    const skill = await post('/api/v1/skill', {
      key: 'local-hub-test',
      name: 'Local test skill',
      description: 'Controlled fixture'
    });
    expect(skill.statusCode).toBe(201);
    const skillId = skill.json().id as string;
    const publish = (instructionTemplate: string) =>
      post(`/api/v1/skill/revisions?id=${skillId}`, {
        manifest: {
          instructionTemplate,
          inputSchemaDigest: 'sha256:' + 'a'.repeat(64),
          outputSchemaDigest: 'sha256:' + 'a'.repeat(64),
          operations: ['test'],
          pluginKeys: []
        }
      });
    const first = await publish('First fixture instruction.');
    expect(first.statusCode).toBe(201);
    const revisionId = first.json().id as string;
    const now = new Date().toISOString();
    const receipt: HubAcquisitionRecord = {
      id: newEntityId(),
      token: newEntityId(),
      tenantId: 'local',
      actorUserId: admin.id,
      sourceKey: 'test-source',
      remoteAssetId: newEntityId(),
      publishSource: 'community',
      requestedVersion: '1.0.0',
      actualVersion: '1.0.0',
      archiveDigest: 'sha256:' + 'b'.repeat(64),
      manifestDigest: first.json().manifestDigest as string,
      entryContentDigest: null,
      sourceKind: 'archive',
      sourceUrl: null,
      finalUrl: null,
      fetchedAt: now,
      inspectionVersion: 1,
      findings: [],
      status: 'installed',
      failure: null,
      installable: true,
      localSkillId: skillId,
      localRevisionId: revisionId,
      publicationDigest: null,
      createdAt: now,
      updatedAt: now
    };
    const store = new SqlSkillHubStore(postgresIsolatedEngine(setup));
    expect(await store.insertAcquisition(receipt)).toBe('created');
    const installed = await read('/api/v1/skills/hub/installed');
    expect(installed.statusCode).toBe(200);
    expect(installed.json().data[0]).toMatchObject({
      acquisitionId: receipt.id,
      skill: { id: skillId, name: 'Local test skill', status: 'active' },
      revisionId,
      revision: { id: revisionId, status: 'ready', revoked: false }
    });
    const history = await read(`/api/v1/skills/hub/acquisitions/${receipt.id}`);
    expect(history.statusCode).toBe(200);
    expect(history.json().data.status).toBe('installed');
    expect(
      (
        await post('/api/v1/skills/hub/use-facts', {
          skillId,
          revisionId,
          useKind: 'discovered'
        })
      ).statusCode
    ).toBe(201);
    const facts = await read(`/api/v1/skills/hub/use-facts?skillId=${skillId}`);
    expect(facts.statusCode).toBe(200);
    expect(facts.json().data).toHaveLength(1);
    expect(facts.json().data[0].useKind).toBe('discovered');
    expect((await publish('Newer fixture instruction.')).statusCode).toBe(201);
    expect((await read('/api/v1/skills/hub/installed')).json().data[0].revision).toEqual({
      id: revisionId,
      status: 'ready',
      revoked: false
    });
    expect(
      (
        await post(`/api/v1/skill/revisions/revocations?id=${revisionId}`, {
          reasonCode: 'test-revoke'
        })
      ).statusCode
    ).toBe(201);
    expect((await read('/api/v1/skills/hub/installed')).json().data[0].revision.revoked).toBe(true);
    expect((await store.getAcquisition('local', receipt.id))?.localRevisionId).toBe(revisionId);
  });
});
