import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { appStoreSettingsSchema, appStoreManifestSchema } from '@keeco/contracts';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { testHost } from './helpers/app-store-preparation.js';

it('persists explicit multiple resources in the original immutable installation plan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-list-configuration-'));
  const db = await SqliteDatabase.open(join(dir, 'data.sqlite'));
  try {
    const owner = { kind: 'local-owner' as const, id: newEntityId() };
    const catalog = await openSqliteAppStoreCatalog(db);
    const installations = await openSqliteAppStoreInstallations(db);
    const item = await catalog.createItem(owner, {
      kind: 'external-app',
      name: 'Calendar source',
      summary: '',
      publisherName: 'KeeCo',
      visibility: 'owner'
    });
    const manifest = appStoreManifestSchema.parse({
      schemaVersion: 1,
      hosts: ['desktop'],
      capabilities: [],
      permissions: [],
      configuration: [
        { key: 'calendarIds', kind: 'string-list', required: true },
        { key: 'credential', kind: 'secret-reference', required: true }
      ]
    });
    const version = await catalog.appendVersion(owner, item.id, {
      label: '1',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest
    });
    await catalog.publish(owner, item.id, version.id, 0);
    const selected = ['calendar-a', 'calendar-b'];
    const secretRef = newEntityId();
    const input = {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: [
        { itemId: item.id, values: { calendarIds: selected, credential: { secretRef } } }
      ]
    };
    const plan = await installations.createPlan(owner, input, testHost);
    selected.push('not-selected');
    expect(plan.graph[0]!.settings).toEqual({
      calendarIds: ['calendar-a', 'calendar-b'],
      credential: { secretRef }
    });
    const reopened = await openSqliteAppStoreInstallations(db);
    expect((await reopened.getPlan(owner, plan.id))!.graph).toEqual(plan.graph);
    const committed = await reopened.commit(owner, plan.id, 'explicit-calendars');
    expect(committed.installation.effectiveRevisionId).toBeNull();
    for (const values of [
      { calendarIds: 'calendar-a', credential: { secretRef } },
      { calendarIds: ['calendar-a'], credential: ['not-a-secret-reference'] }
    ]) {
      await expect(
        installations.createPlan(
          owner,
          { ...input, configuration: [{ itemId: item.id, values }] },
          testHost
        )
      ).rejects.toThrow();
    }
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('bounds resource lists and rejects duplicates or nested secret/reference objects', () => {
  expect(appStoreSettingsSchema.parse({ calendarIds: [] })).toEqual({ calendarIds: [] });
  expect(appStoreSettingsSchema.parse({ calendarIds: ['a', 'b'] })).toEqual({
    calendarIds: ['a', 'b']
  });
  for (const calendarIds of [
    ['a', 'a'],
    [''],
    ['x'.repeat(2049)],
    Array.from({ length: 257 }, (_, i) => String(i)),
    [1],
    [{ secretRef: newEntityId() }]
  ]) {
    expect(appStoreSettingsSchema.safeParse({ calendarIds }).success).toBe(false);
  }
});
