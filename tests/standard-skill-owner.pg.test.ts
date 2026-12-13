import { newEntityId } from '@keeco/ids';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { loadConfig } from '@keeco/config';
import { artifactsSkillAccess } from '@keeco/execution-plane';
import { PLUGIN_SCHEMA, parseAgentPluginPackage, toStandardPackageSupply } from '@keeco/imports';
import { pgPluginPlatformStore, StandardPluginService } from '@keeco/plugin-platform';
import {
  SqlSkillPublicationStore,
  SqlSkillStore,
  SkillPublicationService,
  SkillService
} from '@keeco/skills';
import { createPool, postgresEngine } from '@keeco/storage';
import { StandardSkillOwner } from '../apps/api/src/standard-skill-owner.js';
import { registerSkillRoutes } from '../apps/api/src/skill.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve(
  process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'
);

it.skipIf(!existsSync(configPath))(
  'publishes a standard skill from verified package bytes and fences late acquisition after release',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    const schema = `standard_skill_${randomUUID().replaceAll('-', '')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    let app: ReturnType<typeof Fastify> | null = null;
    try {
      await migrateTestSchema(pool, schema);
      const artifacts = new ArtifactService(
        new InMemoryArtifactMetaStore(),
        new InMemoryBlobStore()
      );
      const skills = new SkillService(
        new SqlSkillStore(postgresEngine(pool, { detached: true })),
        undefined,
        artifactsSkillAccess(artifacts)
      );
      const owner = new StandardSkillOwner(pool, artifacts, skills);
      const standard = new StandardPluginService(pgPluginPlatformStore(pool), {
        artifacts,
        authority: { authorize: async () => true },
        owners: { 'agent-skill': owner }
      });
      const actor = {
        tenantId: newEntityId(),
        subjectId: `user-${randomUUID()}`,
        subjectKind: 'user' as const
      };
      await pool.query('INSERT INTO identity_tenants (id, name) VALUES ($1, $2)', [
        actor.tenantId,
        'Standard skill fixture'
      ]);
      const parsed = parseAgentPluginPackage({
        market: 'agent-plugins',
        files: [
          {
            path: 'plugin.json',
            content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'skill-package' }))
          },
          {
            path: 'skills/hello/SKILL.md',
            content: Buffer.from(
              '---\nname: hello\ndescription: Say hello\n---\nHello from the package.'
            )
          },
          {
            path: 'skills/hello/references/guide.md',
            content: Buffer.from('# Guide\nUse the greeting carefully.')
          }
        ]
      });
      if (!parsed.ok) throw new Error(parsed.error);
      const revision = await standard.importPackage(
        actor,
        toStandardPackageSupply(parsed.pkg),
        randomUUID()
      );
      const installed = await standard.install(actor, {
        packageId: revision.packageId,
        idempotencyKey: randomUUID()
      });
      app = Fastify();
      registerSkillRoutes(app, {
        service: skills,
        standard,
        standardSkillPublication: (tenantId, acquisitionKey) =>
          owner.publicationOf(tenantId, acquisitionKey),
        authorize: async () => true,
        resolveActor: () => ({ tenantId: actor.tenantId, userId: actor.subjectId })
      });
      const before = await app.inject('/api/v1/skill/standard-packages');
      expect(before.statusCode).toBe(200);
      expect(before.json().data[0]).toMatchObject({
        componentId: 'skill:hello',
        availability: 'package-only'
      });
      const active = await standard.enable(actor, installed.id, installed.controlVersion);
      expect(active.observedState).toBe('active');
      const ownerRow = (
        await pool.query<{
          skill_id: string;
          revision_id: string;
          state: string;
        }>(
          `SELECT skill_id, revision_id, state FROM standard_skill_owners
             WHERE tenant_id = $1 AND installation_id = $2`,
          [actor.tenantId, installed.id]
        )
      ).rows[0]!;
      expect(ownerRow.state).toBe('active');
      const catalog = await app.inject('/api/v1/skill/standard-packages');
      expect(catalog.statusCode).toBe(200);
      expect(catalog.json().data[0]).toMatchObject({
        availability: 'published',
        skillId: ownerRow.skill_id,
        revisionId: ownerRow.revision_id,
        publicationDigest: expect.stringMatching(/^sha256:/)
      });
      const publications = new SkillPublicationService(
        skills,
        new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
      );
      expect(
        await publications.resolve(actor.tenantId, catalog.json().data[0].publicationDigest)
      ).toMatchObject({ revisionId: ownerRow.revision_id });
      const skillRevision = await skills.getRevision(actor.tenantId, ownerRow.revision_id);
      expect(skillRevision.manifest).toMatchObject({
        entry: 'SKILL.md',
        assets: expect.arrayContaining([
          expect.objectContaining({ path: 'SKILL.md' }),
          expect.objectContaining({ path: 'references/guide.md' })
        ])
      });
      expect((await skills.readInstruction(actor.tenantId, ownerRow.revision_id)).text).toContain(
        'Hello from the package.'
      );
      const replayOwner = new StandardSkillOwner(pool, artifacts, skills);
      const control = (await standard.inspect(actor, installed.id)).control;
      const acquisition = control.acquisitions[0]!;
      const context = {
        actor,
        installationId: installed.id,
        packageId: revision.packageId,
        revisionDigest: revision.digest,
        controlVersion: acquisition.controlVersion,
        acquisitionKey: acquisition.key,
        component: revision.components[0]!,
        assets: revision.assets.filter((asset) =>
          revision.components[0]!.assetPaths.includes(asset.path)
        )
      };
      expect(await replayOwner.acquire(context)).toEqual({
        resourceId: ownerRow.revision_id,
        acquisitionKey: acquisition.key
      });
      const runId = randomUUID();
      const insertBoundRunSql = `INSERT INTO agent_runs
             (id, tenant_id, workspace_id, authority, idempotency_key,
              idempotency_digest, status, input, budget, usage,
              lease_generation, barrier, driver_state, binding, created_at, updated_at)
           VALUES ($1, $2, 'workspace', 'test', $1, $1, 'running', '{}'::jsonb,
                   '{}'::jsonb, '{}'::jsonb, 1, '{}'::jsonb, '{}'::jsonb,
                   $3::jsonb, now(), now())`;
      const runValues = (id: string) => [
        id,
        actor.tenantId,
        JSON.stringify({ skills: [{ revisionId: ownerRow.revision_id }] })
      ];
      const writer = await pool.connect();
      let disablePromise: ReturnType<typeof standard.disable>;
      let earlyResult: string;
      try {
        await writer.query('BEGIN');
        await writer.query(insertBoundRunSql, runValues(runId));
        disablePromise = standard.disable(actor, active.id, active.controlVersion);
        earlyResult = await Promise.race([
          disablePromise.then(() => 'completed'),
          new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 75))
        ]);
        await writer.query('COMMIT');
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
      expect(earlyResult).toBe('waiting');
      const draining = await disablePromise;
      expect(draining.observedState).toBe('releasing');
      expect((await standard.inspect(actor, active.id)).control.phase).toBe('releasing');
      expect((await skills.getRevision(actor.tenantId, ownerRow.revision_id)).revoked).toBe(false);
      await expect(pool.query(insertBoundRunSql, runValues(randomUUID()))).rejects.toThrow(
        'not accepting new runs'
      );
      const recoveringStore = pgPluginPlatformStore(pool);
      const resumedStandard = new StandardPluginService(recoveringStore, {
        artifacts,
        // Recovery completes an already authorized cleanup, even after the
        // initiating actor loses permission or its session expires.
        authority: { authorize: async () => false },
        owners: { 'agent-skill': replayOwner }
      });
      expect(await resumedStandard.reconcileTransitions()).toMatchObject({
        draining: 1,
        failed: []
      });
      expect(await resumedStandard.reconcileTransitions()).toMatchObject({
        draining: 1,
        failed: []
      });
      const drainAudits = await recoveringStore.transactStandard(actor.tenantId, (state) =>
        state.audits.filter(
          (audit) => audit.installationId === active.id && audit.action === 'release_draining'
        )
      );
      expect(drainAudits).toHaveLength(1);
      await pool.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [runId]);
      const competingStandard = new StandardPluginService(pgPluginPlatformStore(pool), {
        artifacts,
        authority: { authorize: async () => false },
        owners: { 'agent-skill': replayOwner }
      });
      const recoveredPasses = await Promise.all([
        resumedStandard.reconcileTransitions(),
        competingStandard.reconcileTransitions()
      ]);
      expect(recoveredPasses.flatMap((pass) => pass.failed)).toEqual([]);
      expect(recoveredPasses.reduce((sum, pass) => sum + pass.completed, 0)).toBe(1);
      const disabled = (await standard.inspect(actor, active.id)).installation;
      expect(disabled.observedState).toBe('installed_disabled');
      expect((await app.inject('/api/v1/skill/standard-packages')).json().data[0]).toMatchObject({
        availability: 'package-only',
        skillId: ownerRow.skill_id
      });
      expect((await skills.getRevision(actor.tenantId, ownerRow.revision_id)).revoked).toBe(true);
      await expect(
        skills.readInstruction(actor.tenantId, ownerRow.revision_id)
      ).rejects.toMatchObject({
        code: 'skill_revoked'
      });
      await expect(
        publications.resolve(actor.tenantId, catalog.json().data[0].publicationDigest)
      ).rejects.toMatchObject({ code: 'skill_revoked' });
      expect(
        (
          await pool.query<{ state: string }>(
            'SELECT state FROM standard_skill_owners WHERE tenant_id = $1 AND acquisition_key = $2',
            [actor.tenantId, acquisition.key]
          )
        ).rows[0]?.state
      ).toBe('released');
      await expect(replayOwner.acquire(context)).rejects.toThrow('has been released');
      await replayOwner.release(context);
      const late = {
        ...context,
        acquisitionKey: `${installed.id}:late:skill:hello`,
        controlVersion: acquisition.controlVersion + 1
      };
      await replayOwner.release(late);
      await expect(owner.acquire(late)).rejects.toThrow('has been released');
      const interrupted = {
        ...context,
        acquisitionKey: `${installed.id}:interrupted:skill:hello`,
        controlVersion: acquisition.controlVersion + 2
      };
      const publish = skills.publishRevision.bind(skills);
      vi.spyOn(skills, 'publishRevision').mockImplementationOnce(async (input) => {
        await publish(input);
        throw new Error('simulated process loss after skill publication');
      });
      await expect(owner.acquire(interrupted)).rejects.toThrow('simulated process loss');
      vi.restoreAllMocks();
      const interruptedRow = (
        await pool.query<{ skill_key: string; manifest_digest: string; state: string }>(
          `SELECT skill_key, manifest_digest, state FROM standard_skill_owners
             WHERE tenant_id = $1 AND acquisition_key = $2`,
          [actor.tenantId, interrupted.acquisitionKey]
        )
      ).rows[0]!;
      expect(interruptedRow).toMatchObject({ state: 'preparing' });
      expect(interruptedRow.manifest_digest).toMatch(/^sha256:/);
      const halfPublished = await skills.getSkill(actor.tenantId, {
        key: interruptedRow.skill_key
      });
      const strandedRevision = (await skills.listRevisions(actor.tenantId, halfPublished.id))[0]!;
      await replayOwner.release(interrupted);
      expect((await skills.getRevision(actor.tenantId, strandedRevision.id)).revoked).toBe(true);
      await expect(owner.acquire(interrupted)).rejects.toThrow('has been released');

      const unsupported = parseAgentPluginPackage({
        market: 'agent-plugins',
        files: [
          {
            path: 'plugin.json',
            content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'image-skill' }))
          },
          {
            path: 'skills/image/SKILL.md',
            content: Buffer.from('---\nname: image\ndescription: Image skill\n---\nSee diagram.')
          },
          {
            path: 'skills/image/assets/diagram.png',
            content: Buffer.from([0x89, 0x50, 0x4e, 0x47])
          }
        ]
      });
      if (!unsupported.ok) throw new Error(unsupported.error);
      const unsupportedRevision = await standard.importPackage(
        actor,
        toStandardPackageSupply(unsupported.pkg),
        randomUUID()
      );
      const unsupportedInstallation = await standard.install(actor, {
        packageId: unsupportedRevision.packageId,
        idempotencyKey: randomUUID()
      });
      await expect(
        standard.enable(actor, unsupportedInstallation.id, unsupportedInstallation.controlVersion)
      ).resolves.toMatchObject({ observedState: 'failed', lastError: 'component_failed' });
      const failed = await standard.inspect(actor, unsupportedInstallation.id);
      expect(failed.control.phase).toBe('idle');
      expect(
        failed.control.acquisitions.some(
          (row) => row.failure === 'component_failed' && row.released
        )
      ).toBe(true);
      expect(await resumedStandard.reconcileTransitions()).toMatchObject({
        completed: 0,
        failed: []
      });
      const recovered = (await standard.inspect(actor, unsupportedInstallation.id)).installation;
      expect(recovered.observedState).toBe('failed');
      expect(
        (
          await pool.query<{ state: string }>(
            'SELECT state FROM standard_skill_owners WHERE tenant_id = $1 AND installation_id = $2',
            [actor.tenantId, unsupportedInstallation.id]
          )
        ).rows[0]?.state
      ).toBe('released');

      // Simulate process death after the owner published a revision but before
      // its receipt reached the standard control row. Recovery must still
      // revoke that revision using the durable acquisition key.
      const crashed = await standard.install(actor, {
        packageId: revision.packageId,
        idempotencyKey: randomUUID()
      });
      const crashedOperationId = randomUUID();
      const crashedKey = `${crashed.id}:${crashed.controlVersion + 1}:skill:hello`;
      await recoveringStore.transactStandard(actor.tenantId, (state) => {
        const row = state.installations.find((value) => value.id === crashed.id)!;
        const control = state.controls.find((value) => value.installationId === crashed.id)!;
        row.controlVersion++;
        row.desiredState = 'enabled';
        row.observedState = 'installed_disabled';
        row.updatedAt = new Date().toISOString();
        control.phase = 'activating';
        control.operation = 'enable';
        control.operationId = crashedOperationId;
        control.acquisitions = [
          {
            key: crashedKey,
            componentId: revision.components[0]!.id,
            packageId: revision.packageId,
            controlVersion: row.controlVersion,
            resourceId: null,
            released: false
          }
        ];
        state.audits.push({
          id: randomUUID(),
          tenantId: actor.tenantId,
          actorId: actor.subjectId,
          actorKind: actor.subjectKind,
          action: 'enable_requested',
          installationId: crashed.id,
          packageId: revision.packageId,
          at: new Date().toISOString(),
          detail: { controlVersion: row.controlVersion, operationId: crashedOperationId }
        });
      });
      const crashContext = {
        ...context,
        installationId: crashed.id,
        controlVersion: crashed.controlVersion + 1,
        acquisitionKey: crashedKey
      };
      const unrecorded = await replayOwner.acquire(crashContext);
      expect(
        (await standard.inspect(actor, crashed.id)).control.acquisitions[0]?.resourceId
      ).toBeNull();
      expect(await resumedStandard.reconcileTransitions()).toMatchObject({
        completed: 1,
        failed: []
      });
      expect((await standard.inspect(actor, crashed.id)).installation.observedState).toBe(
        'installed_disabled'
      );
      expect((await skills.getRevision(actor.tenantId, unrecorded.resourceId)).revoked).toBe(true);
      await expect(replayOwner.acquire(crashContext)).rejects.toThrow('has been released');

      const legacy = await standard.install(actor, {
        packageId: revision.packageId,
        idempotencyKey: randomUUID()
      });
      await recoveringStore.transactStandard(actor.tenantId, (state) => {
        const row = state.installations.find((value) => value.id === legacy.id)!;
        const control = state.controls.find((value) => value.installationId === legacy.id)!;
        row.controlVersion++;
        row.desiredState = 'enabled';
        control.phase = 'activating';
        control.operation = 'enable';
        control.operationId = randomUUID();
        state.audits.push({
          id: randomUUID(),
          tenantId: actor.tenantId,
          actorId: actor.subjectId,
          actorKind: actor.subjectKind,
          action: 'enable_requested',
          installationId: legacy.id,
          packageId: revision.packageId,
          at: new Date().toISOString(),
          detail: { controlVersion: row.controlVersion }
        });
      });
      expect(await resumedStandard.reconcileTransitions()).toMatchObject({
        completed: 0,
        failed: []
      });
      expect((await standard.inspect(actor, legacy.id)).control.phase).toBe('activating');
      expect(
        (await standard.recover(actor, legacy.id, legacy.controlVersion + 1)).observedState
      ).toBe('installed_disabled');
    } finally {
      try {
        await app?.close();
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  },
  30_000
);
