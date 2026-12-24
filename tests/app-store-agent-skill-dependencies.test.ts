import { pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, SqliteDatabase, postgresEngine } from '@keeco/storage';
import {
  SkillService,
  SkillPublicationService,
  openSqliteSkillStore,
  SqlSkillStore,
  SqlSkillPublicationStore
} from '@keeco/skills';
import {
  NativeAgentBuildService,
  CandidateConfigurationService,
  AgentAdmissionService,
  AgentLifecycleService,
  SqlAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import {
  openSqliteAppStoreCatalog,
  SqlAppStoreCatalog,
  openSqliteAppStoreInstallations,
  publicationBinding
} from '@keeco/plugin-platform/resources';
import { skillPublicationResolver } from '@keeco/execution-plane';
import {
  AgentPublicationSource,
  type AgentPublicationAuthority
} from '@keeco/plugins/composition/bindings/agent.publication';
import { SkillPublicationSource } from '@keeco/plugins/composition/bindings/skill.publication';
import { seedAgentSource } from './helpers/agent-source-evidence.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { testHost } from './helpers/app-store-preparation.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

describe.each(['sqlite', 'pg'] as const)(
  'original Agent Skill dependency publication (%s)',
  (driver) => {
    const schema = `agent_skill_${randomBytes(6).toString('hex')}`;
    let pool: Pool;
    beforeAll(async () => {
      if (driver !== 'pg') return;
      const config = await loadConfig('.local/test-database.yaml');
      if (!config.database) throw new Error('Real isolated PostgreSQL required');
      pool = createPool(boundedTestDatabase(config.database, schema), () => {});
      await migrateTestSchema(pool, schema);
    }, 60000);
    afterAll(async () => {
      if (pool) {
        await dropTestSchema(pool, schema);
        await pool.end();
      }
    });
    async function fixture() {
      const root = await mkdtemp(join(tmpdir(), 'keeco-agent-skill-'));
      const db =
        driver === 'sqlite' ? await SqliteDatabase.open(join(root, 'isolated.sqlite')) : undefined;
      const store = db
        ? await openSqliteAgentPlatformStore(db)
        : new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
            personalDataOwner: 'accountId'
          });
      const catalog = db
        ? await openSqliteAppStoreCatalog(db)
        : new SqlAppStoreCatalog(postgresEngine(pool));
      const installations = db
        ? await openSqliteAppStoreInstallations(db)
        : pgAppStoreInstallations(pool);
      const skills = new SkillService(
        db
          ? await openSqliteSkillStore(db)
          : new SqlSkillStore(postgresEngine(pool, { detached: true }))
      );
      const pins = new SkillPublicationService(
        skills,
        db
          ? await openSqliteSkillPublicationStore(db)
          : new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
      );
      const { scope, agent, author } = await seedAgentSource(store);
      if (!db)
        await pool.query(
          "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Isolated source','personal','active')",
          [scope.tenantId]
        );
      const owner = { kind: 'account' as const, id: scope.userId };
      const principal = {
        kind: 'account' as const,
        accountId: owner.id,
        scope,
        proof: { kind: 'session' as const, sessionId: agent.id }
      };
      const skillSource = new SkillPublicationSource(catalog, skills, pins, {
        authorize: async () => true,
        owner: async (creation) => creation.creator
      });
      const source = new AgentPublicationSource(
        catalog,
        store,
        { authorize: async () => true, owner: async (creation) => creation.creator },
        skillSource
      );
      const skill = await skills.createNativeFromInstruction(principal, {
        tenantId: scope.tenantId,
        actor: scope.userId,
        name: 'Required review',
        instruction: 'Read every supplied section.'
      });
      const pin = await pins.capture(scope.tenantId, skill.latestRevisionId!);
      const published = await skillSource.publish({
        principal,
        owner,
        tenantId: scope.tenantId,
        revisionId: skill.latestRevisionId!,
        idempotencyKey: 'skill',
        visibility: 'owner'
      });
      const draft = (await store.getDraft(scope.tenantId, agent.id))!;
      await author.updateDraft({
        tenantId: scope.tenantId,
        agentId: agent.id,
        actor: scope.userId,
        expectedVersion: draft.version,
        spec: {
          ...draft.spec,
          dependencyRequirements: [
            { id: 'review', kind: 'skill', revisionDigest: pin.revisionDigest }
          ]
        }
      });
      const configuration = new CandidateConfigurationService(store, {
        dependencies: skillPublicationResolver(pins, async () => true)
      });
      const { candidate } = await new NativeAgentBuildService(store, async () => true).build(
        scope,
        { agentId: agent.id, expectedDraftVersion: draft.version + 1 }
      );
      const admitted = await new AgentAdmissionService(
        store,
        configuration,
        async () => true
      ).requestAdmission(scope, { agentId: agent.id, candidateId: candidate.id });
      expect(admitted.decision.outcome).toBe('approved');
      const { release } = await new AgentLifecycleService(store).publishRelease({
        tenantId: scope.tenantId,
        agentId: agent.id,
        revisionId: admitted.revision!.id,
        channel: 'stable',
        actor: scope.userId
      });
      const input = {
        principal,
        owner,
        release,
        visibility: 'owner' as const,
        dependencyBindings: [
          { dependencyId: 'review', itemId: published.item.id, versionId: published.version.id }
        ]
      };
      async function failPublication(enabled: boolean) {
        if (db) {
          await db.query('DROP TRIGGER IF EXISTS fail_agent_skill_publication');
          if (enabled)
            await db.query(
              "CREATE TRIGGER fail_agent_skill_publication BEFORE INSERT ON plugin_resource_publication_admissions BEGIN SELECT RAISE(ABORT,'isolated_publication_failure'); END"
            );
        } else {
          await pool.query(
            'DROP TRIGGER IF EXISTS fail_agent_skill_publication ON plugin_resource_publication_admissions'
          );
          if (enabled) {
            await pool.query(
              "CREATE OR REPLACE FUNCTION fail_agent_skill_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_publication_failure'; END $$"
            );
            await pool.query(
              'CREATE TRIGGER fail_agent_skill_publication BEFORE INSERT ON plugin_resource_publication_admissions FOR EACH ROW EXECUTE FUNCTION fail_agent_skill_publication()'
            );
          }
        }
      }
      return {
        failPublication,
        db,
        store,
        catalog,
        installations,
        skills,
        pins,
        source,
        skillSource,
        scope,
        owner,
        principal,
        skill,
        published,
        input,
        close: async () => {
          await failPublication(false);
          skillSource.dispose();
          await db?.close();
          await rm(root, { recursive: true, force: true });
        }
      };
    }
    it('reads exact installed source facts after withdrawal and publisher shutdown, but not after Skill revocation', async () => {
      const f = await fixture();
      try {
        const published = await f.source.publish(f.input);
        const original = await f.source.resolvePublished(
          f.owner,
          published.item.id,
          published.version.id
        );
        expect(original.release.id).toBe(f.input.release.id);
        expect(original.configuration!.dependencies).toContainEqual(
          expect.objectContaining({
            id: 'review',
            revisionId: f.skill.latestRevisionId
          })
        );
        await expect(
          f.source.resolveInstalled(
            { ...f.owner, id: f.input.release.id },
            published.item.id,
            published.version.id
          )
        ).rejects.toMatchObject({ code: 'app_store_forbidden' });
        await f.catalog.withdraw(f.owner, published.item.id, published.item.head.revision);
        await f.catalog.withdraw(f.owner, f.published.item.id, f.published.item.head.revision);
        await expect(
          f.source.resolvePublished(f.owner, published.item.id, published.version.id)
        ).rejects.toMatchObject({ code: 'app_store_unpublished' });
        f.skillSource.dispose();
        const retained = await f.source.resolveInstalled(
          f.owner,
          published.item.id,
          published.version.id
        );
        expect(retained.release).toEqual(original.release);
        expect(retained.candidate).toEqual(original.candidate);
        expect(retained.artifact).toEqual(original.artifact);
        expect(retained.configuration).toEqual(original.configuration);
        await f.skills.revokeRevision({
          tenantId: f.scope.tenantId,
          revisionId: f.skill.latestRevisionId!,
          actor: f.scope.userId,
          reasonCode: 'isolated_runtime_revocation'
        });
        await expect(
          f.source.resolveInstalled(f.owner, published.item.id, published.version.id)
        ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
      } finally {
        await f.close();
      }
    });
    it('refuses revoked Agent releases and catalog versions during installed source reading', async () => {
      const f = await fixture();
      try {
        const published = await f.source.publish(f.input);
        await f.source.resolveInstalled(f.owner, published.item.id, published.version.id);
        await new AgentLifecycleService(f.store).revokeRelease({
          tenantId: f.scope.tenantId,
          releaseId: f.input.release.id,
          reasonCode: 'isolated_revocation',
          actor: f.scope.userId
        });
        await expect(
          f.source.resolveInstalled(f.owner, published.item.id, published.version.id)
        ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
        await f.catalog.revokeVersion(
          f.owner,
          published.item.id,
          published.version.id,
          published.item.head.revision
        );
        await expect(
          f.source.resolveInstalled(f.owner, published.item.id, published.version.id)
        ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
      } finally {
        await f.close();
      }
    });
    it('rejects corrupted retained declarations and a missing installed dependency verifier', async () => {
      const f = await fixture();
      try {
        const published = await f.source.publish(f.input);
        const authority: AgentPublicationAuthority = {
          authorize: async () => true,
          owner: async (creation) => creation.creator
        };
        for (const corruption of ['manifest', 'digest', 'label'] as const) {
          const catalog = new Proxy(f.catalog, {
            get(target, key) {
              if (key === 'getVersion')
                return async (...args: Parameters<typeof target.getVersion>) => {
                  const version = await target.getVersion(args[0], args[1], args[2]);
                  if (!version) return version;
                  return corruption === 'manifest'
                    ? { ...version, manifest: { ...version.manifest, hosts: ['web'] } }
                    : corruption === 'digest'
                      ? { ...version, artifactDigest: `sha256:${'0'.repeat(64)}` }
                      : { ...version, label: 'corrupted' };
                };
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }
          });
          const reader = new AgentPublicationSource(catalog, f.store, authority, f.skillSource);
          await expect(
            reader.resolveInstalled(f.owner, published.item.id, published.version.id)
          ).rejects.toMatchObject({ code: 'app_store_source_drift' });
        }
        const unavailable = new AgentPublicationSource(f.catalog, f.store, authority, {
          verifyDependency: (...args) => f.skillSource.verifyDependency(...args)
        });
        await expect(
          unavailable.resolveInstalled(f.owner, published.item.id, published.version.id)
        ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
      } finally {
        await f.close();
      }
    });
    it.each(['manifest', 'label'] as const)(
      'rejects a changed installed Skill dependency %s',
      async (corruption) => {
        const f = await fixture();
        try {
          const published = await f.source.publish(f.input);
          const catalog = new Proxy(f.catalog, {
            get(target, key) {
              if (key === 'getVersion')
                return async (...args: Parameters<typeof target.getVersion>) => {
                  const version = await target.getVersion(args[0], args[1], args[2]);
                  if (!version || args[1] !== f.published.item.id) return version;
                  return corruption === 'manifest'
                    ? { ...version, manifest: { ...version.manifest, hosts: ['web'] } }
                    : { ...version, label: 'corrupted-dependency' };
                };
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }
          });
          const skillReader = new SkillPublicationSource(catalog, f.skills, f.pins, {
            authorize: async () => true,
            owner: async (creation) => creation.creator
          });
          const reader = new AgentPublicationSource(
            f.catalog,
            f.store,
            {
              authorize: async () => true,
              owner: async (creation) => creation.creator
            },
            skillReader
          );
          await expect(
            reader.resolveInstalled(f.owner, published.item.id, published.version.id)
          ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
        } finally {
          await f.close();
        }
      }
    );
    it('recovers the original dependency mapping after an actual publication transaction fails', async () => {
      const f = await fixture();
      try {
        await f.failPublication(true);
        await expect(f.source.publish(f.input)).rejects.toThrow('isolated_publication_failure');
        const [reserved] = await f.catalog.listItems(f.owner, 'agent');
        expect(reserved?.head).toMatchObject({ versionId: null, revision: 0 });
        await f.failPublication(false);
        await expect(
          f.source.publish({ ...f.input, dependencyBindings: [] })
        ).rejects.toMatchObject({ code: 'app_store_idempotency_conflict' });
        const accepted = await f.source.publish(f.input);
        expect(accepted.item.id).toBe(reserved!.id);
        expect(accepted.version.manifest).toMatchObject({
          schemaVersion: 2,
          composition: {
            requires: [{ itemId: f.published.item.id, versionId: f.published.version.id }]
          }
        });
        expect(await f.source.publish(f.input)).toEqual(accepted);
      } finally {
        await f.close();
      }
    });
    it('rejects missing, extra, substituted and unpublished dependencies before reserving an Agent version', async () => {
      const f = await fixture();
      try {
        const first = await f.skills.getRevision(f.scope.tenantId, f.skill.latestRevisionId!);
        const next = await f.skills.publishNativeRevision(f.principal, {
          tenantId: f.scope.tenantId,
          skillId: f.skill.id,
          actor: f.scope.userId,
          manifest: {
            ...(first.manifest as object),
            instructionTemplate: 'Different revision.'
          } as never
        });
        const newer = await f.skillSource.publish({
          principal: f.principal,
          owner: f.owner,
          tenantId: f.scope.tenantId,
          revisionId: next.revision.id,
          idempotencyKey: 'newer',
          visibility: 'owner'
        });
        for (const bindings of [
          [],
          [{ ...f.input.dependencyBindings[0]!, dependencyId: 'other' }],
          [f.input.dependencyBindings[0]!, f.input.dependencyBindings[0]!],
          [{ ...f.input.dependencyBindings[0]!, versionId: newer.version.id }],
          [{ ...f.input.dependencyBindings[0]!, unexpected: 'discarded' }]
        ]) {
          await expect(
            f.source.publish({ ...f.input, dependencyBindings: bindings })
          ).rejects.toThrow();
          expect(await f.catalog.listItems(f.owner, 'agent')).toEqual([]);
        }
        await f.catalog.withdraw(f.owner, newer.item.id, newer.item.head.revision);
        await expect(f.source.publish(f.input)).rejects.toThrow();
        expect(await f.catalog.listItems(f.owner, 'agent')).toEqual([]);
      } finally {
        await f.close();
      }
    });
    it('publishes the actual admitted Skill pin into the original Agent graph and preserves replay', async () => {
      const f = await fixture();
      try {
        const result = await f.source.publish(f.input);
        expect(result.version.manifest).toMatchObject({
          schemaVersion: 2,
          composition: {
            provides: [{ kind: 'agent' }],
            contains: [],
            requires: [{ itemId: f.published.item.id, versionId: f.published.version.id }]
          }
        });
        const plan = await f.installations.createPlan(
          f.owner,
          {
            itemId: result.item.id,
            versionId: result.version.id,
            host: 'desktop',
            versionPolicy: 'fixed',
            configuration: []
          },
          testHost
        );
        expect(plan.graph.map((n) => n.itemId)).toEqual([result.item.id, f.published.item.id]);
        expect(await f.source.publish(f.input)).toEqual(result);
        await expect(
          f.source.publish({ ...f.input, dependencyBindings: [] })
        ).rejects.toMatchObject({ code: 'app_store_idempotency_conflict' });
        const binding = await publicationBinding(
          f.catalog,
          f.owner,
          result.item.id,
          result.version.id
        );
        expect(await f.source.verify(binding)).not.toBeNull();
        const first = await f.skills.getRevision(f.scope.tenantId, f.skill.latestRevisionId!);
        const newer = await f.skills.publishNativeRevision(f.principal, {
          tenantId: f.scope.tenantId,
          skillId: f.skill.id,
          actor: f.scope.userId,
          manifest: {
            ...(first.manifest as object),
            instructionTemplate: 'Later publication must not move the Agent pin.'
          } as never
        });
        await f.skillSource.publish({
          principal: f.principal,
          owner: f.owner,
          tenantId: f.scope.tenantId,
          revisionId: newer.revision.id,
          idempotencyKey: 'later',
          visibility: 'owner'
        });
        expect(await f.source.verify(binding)).not.toBeNull();
        expect(
          (await publicationBinding(f.catalog, f.owner, result.item.id, result.version.id)).graph
        ).toEqual(binding.graph);
        await expect(f.source.revalidate(f.owner, plan.graph)).resolves.toBeUndefined();
        await f.skills.revokeRevision({
          tenantId: f.scope.tenantId,
          revisionId: f.skill.latestRevisionId!,
          actor: f.scope.userId,
          reasonCode: 'withdrawn'
        });
        await expect(f.source.verify(binding)).rejects.toMatchObject({
          code: 'app_store_admission_denied'
        });
        expect(await f.source.publish(f.input)).toEqual(result);
      } finally {
        await f.close();
      }
    });
  }
);
