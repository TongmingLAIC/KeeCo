import { hostPluginBinding } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { defaultProjectAppearance, projectAppearanceSchema } from '@keeco/contracts';
import { openSqliteProjects } from '@keeco/plugins/sessions';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('persists validated project marks, preserves omitted values, and upgrades legacy projects without changing identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-project-appearance-'));
  const key = randomBytes(32);
  let runtime: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    const boot = () =>
      startPersonalLocal(
        configSchema.parse({
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'project_appearance_test'
          },
          personal: { dataRoot: join(root, 'data') },
          artifacts: { directory: join(root, 'attachments') },
          logging: { level: 'silent' }
        }),
        {
          admissionRuns: true,
          hostKey: {
            id: 'project-appearance-test',
            state: async () => 'available',
            current: async () => ({ keyId: 'project-appearance-test', key }),
            historical: async () => null,
            close: async () => {}
          }
        }
      );
    runtime = await boot();
    const login = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'appearance-test'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `project_appearance_test=${login.token}`
    };
    const post = (url: string, payload: unknown) =>
      runtime!.app.inject({ method: 'POST', url, headers, payload: payload as object });
    const get = (id: string) => runtime!.app.inject({ url: `/api/v1/projects/${id}`, headers });
    const legacyInput = { name: '保留旧项目', description: '', commandKey: 'legacy-create' };
    const legacyResponse = await post('/api/v1/projects', legacyInput);
    expect(legacyResponse.statusCode, legacyResponse.body).toBe(200);
    const legacy = legacyResponse.json().project;
    const database = runtime.runtime.context.sqliteDatabase;
    // Reproduce the pre-appearance schema with real legacy data and command receipts.
    await database.query('ALTER TABLE projects DROP COLUMN appearance');
    await database.query("DELETE FROM keeco_schema_versions WHERE domain='project-appearance'");
    await database.query("DELETE FROM keeco_domain_migrations WHERE domain='project-appearance'");
    await openSqliteProjects(database);
    const migrated = (await get(legacy.id)).json().project;
    expect(migrated).toEqual(legacy);
    expect((await post('/api/v1/projects', legacyInput)).json().project.id).toBe(legacy.id);

    const appearance = { kind: 'icon', value: 'rocket', color: 'purple' } as const;
    const input = {
      name: '图标项目',
      description: '',
      commandKey: 'appearance-create',
      appearance
    };
    const createdResponse = await post('/api/v1/projects', input);
    expect(createdResponse.statusCode, createdResponse.body).toBe(200);
    const created = createdResponse.json().project;
    expect(created.appearance).toEqual(appearance);
    expect((await post('/api/v1/projects', input)).json().project.id).toBe(created.id);
    expect(
      (await post('/api/v1/projects', { ...input, appearance: { ...appearance, color: 'blue' } }))
        .statusCode
    ).toBe(409);
    expect((await get(created.id)).json().project.appearance).toEqual(appearance);
    const update = {
      name: '改名仍保留图标',
      description: '保留',
      lifecycle: 'active',
      expectedRevision: created.revision
    };
    const renamed = (await post(`/api/v1/projects/${created.id}/update`, update)).json().project;
    expect(renamed.appearance).toEqual(appearance);
    const emoji = { kind: 'emoji', value: '🚀', color: 'purple' } as const;
    const edited = await post(`/api/v1/projects/${created.id}/update`, {
      ...update,
      expectedRevision: renamed.revision,
      appearance: emoji
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().project.appearance).toEqual(emoji);
    expect(
      (
        await post(`/api/v1/projects/${created.id}/update`, {
          ...update,
          appearance: defaultProjectAppearance
        })
      ).statusCode
    ).toBe(409);
    const reset = await post(`/api/v1/projects/${created.id}/update`, {
      ...update,
      expectedRevision: edited.json().project.revision,
      appearance: defaultProjectAppearance
    });
    expect(reset.statusCode, reset.body).toBe(200);
    expect(reset.json().project.appearance).toEqual(defaultProjectAppearance);
    for (const invalid of [
      { ...appearance, value: '<svg onload=alert(1)>' },
      { ...appearance, color: 'url(https://example.invalid)' },
      { ...appearance, kind: 'external' },
      { kind: 'emoji', value: 'arbitrary text', color: 'blue' },
      { ...appearance, extra: true }
    ]) {
      expect(projectAppearanceSchema.safeParse(invalid).success).toBe(false);
      expect(
        (await post('/api/v1/projects', { ...input, commandKey: 'invalid', appearance: invalid }))
          .statusCode
      ).toBe(400);
    }
    await openSqliteProjects(database);
    expect((await get(created.id)).json().project.appearance).toEqual(defaultProjectAppearance);
    await runtime.close();
    runtime = await boot();
    await expect.poll(() => hostPluginBinding(runtime!, 'projects')).toBeTruthy();
    const restarted = await get(created.id);
    expect(restarted.statusCode, restarted.body).toBe(200);
    expect(restarted.json().project.appearance).toEqual(defaultProjectAppearance);
    expect((await get(legacy.id)).json().project.id).toBe(legacy.id);
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
