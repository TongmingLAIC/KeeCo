import { testHost } from './helpers/app-store-preparation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SkillService, openSqliteSkillStore, SkillPublicationService } from '@keeco/skills';
import { SkillPublicationSource } from '@keeco/plugins/composition/bindings/skill.publication';
import {
  pluginResourceRegistration,
  openComposition,
  sqliteOwnerRegistration
} from '@keeco/plugins/composition';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';
it('dispatches only the known Skill producer and refuses captured source calls after provider replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-skill-provider-'));
  const ctx = new Context();
  const composition = openComposition(ctx, [
    { id: 'db', name: '@keeco/storage-sqlite' },
    { id: 'store', name: '@keeco/plugin-platform/resources' }
  ]);
  try {
    await composition.mount(sqliteOwnerRegistration(join(root, 'isolated.sqlite')));
    const fiber = await composition.mount(pluginResourceRegistration({ sqlite: true }));
    const services = ctx.pluginResources,
      db = ctx.sqliteDatabase;
    const skills = new SkillService(await openSqliteSkillStore(db)),
      pins = new SkillPublicationService(skills, await openSqliteSkillPublicationStore(db));
    const owner = { kind: 'local-owner' as const, id: newEntityId() },
      scope = { tenantId: newEntityId(), userId: newEntityId() };
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.id,
      deviceId: newEntityId(),
      scope,
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    const source = new SkillPublicationSource(services.catalog, skills, pins, {
      authorize: async (p) => p.kind === 'local-owner' && p.ownerId === owner.id,
      owner: async (creation) => creation.creator
    });
    services.attachSkillSource!(source);
    const skill = await skills.createNativeFromInstruction(principal, {
      tenantId: scope.tenantId,
      actor: scope.userId,
      name: 'Lifecycle',
      instruction: 'Review supplied text.'
    });
    const command = {
      principal,
      owner,
      tenantId: scope.tenantId,
      revisionId: skill.latestRevisionId!,
      idempotencyKey: 'first',
      visibility: 'owner' as const
    };
    const receipt = await source.publish(command);
    const input = {
      itemId: receipt.item.id,
      versionId: receipt.version.id,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: []
    };
    await expect(services.management.createPlan(owner, input, testHost)).rejects.toMatchObject({
      code: 'app_store_host_unavailable'
    });
    // Storage-only plan fixture: exercise source revalidation without claiming a host exists.
    const plan = await services.installations.createPlan(owner, input, testHost);
    await services.management.commit(owner, plan.id, 'initial');
    const mapped = await services.catalog.getSource(owner, receipt.item.id, receipt.version.id);
    const { itemId: _item, versionId: _version, ...definition } = mapped!;
    const corrupt = () =>
      db.query('UPDATE plugin_resource_source_revisions SET definition_json=? WHERE version_id=?', [
        JSON.stringify({ ...definition, sourceIdentity: 'unrecognized.producer' }),
        receipt.version.id
      ]);
    await expect(corrupt()).rejects.toThrow('app_store_source_immutable');
    // Deliberate stored-record corruption in this throwaway database exercises
    // producer dispatch independently of the immutable storage guard above.
    await db.query('DROP TRIGGER store_source_revision_immutable');
    await corrupt();
    await expect(services.management.commit(owner, plan.id, 'corrupt')).rejects.toMatchObject({
      code: 'app_store_admission_denied'
    });
    await db.query(
      'UPDATE plugin_resource_source_revisions SET definition_json=? WHERE version_id=?',
      [JSON.stringify(definition), receipt.version.id]
    );
    await fiber.dispose();
    await expect(source.publish(command)).rejects.toMatchObject({ code: 'app_store_unavailable' });
    const replacement = ctx.plugin(pluginResourceRegistration({ sqlite: true }).plugin);
    await replacement;
    await expect(source.publish(command)).rejects.toMatchObject({ code: 'app_store_unavailable' });
    await expect(
      ctx.pluginResources.management.commit(owner, plan.id, 'replacement')
    ).rejects.toMatchObject({
      code: 'app_store_unavailable'
    });
    expect((await db.query('SELECT COUNT(*) AS n FROM plugin_resource_versions')).rows[0]?.n).toBe(
      1
    );
    await replacement.dispose();
    expect((await db.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
  } finally {
    await composition.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
