import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

it.skipIf(!existsSync(configPath))(
  'the API installs a standard skill into the real skill catalog and withdraws it on disable',
  async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Test database is not configured');
    const schema = `api_standard_skill_${randomUUID().replaceAll('-', '')}`;
    const connection = new URL(loaded.database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const database = {
      ...loaded.database,
      connectionString: connection.toString(),
      schema,
      maxConnections: 5
    };
    const pool = createPool(database, () => {});
    const artifactDir = await mkdtemp(join(tmpdir(), 'keeco-standard-skill-'));
    let api: Awaited<ReturnType<typeof buildApp>> | null = null;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory: artifactDir },
          secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
          logging: { level: 'silent' }
        })
      );
      const register = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'standard-skill@example.test',
          password: 'standard-skill-password-123'
        }
      });
      expect(register.statusCode, register.body).toBe(201);
      const rawCookie = register.headers['set-cookie'];
      const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0];
      if (!cookie) throw new Error('Registration did not create a session');
      const call = async (
        method: 'GET' | 'POST',
        url: string,
        payload?: Record<string, unknown>
      ) => {
        const response = await api!.app.inject({
          method,
          url,
          headers: { cookie },
          ...(payload ? { payload } : {})
        });
        expect(response.statusCode, `${method} ${url}: ${response.body}`).toBeLessThan(300);
        return response.json();
      };
      const imported = await call('POST', '/api/v1/standard-plugins/imports', {
        idempotencyKey: 'standard-skill-import',
        files: [
          {
            path: 'plugin.json',
            contentBase64: Buffer.from(
              JSON.stringify({ $schema: pluginSchema, name: 'standard-skill', version: '1.0.0' })
            ).toString('base64')
          },
          {
            path: 'skills/hello/SKILL.md',
            contentBase64: Buffer.from(
              '---\nname: hello\ndescription: Friendly standard skill\n---\nHello from KeeCo.'
            ).toString('base64')
          }
        ]
      });
      const installation = await call('POST', '/api/v1/standard-plugins/installations', {
        packageId: imported.revision.packageId,
        idempotencyKey: 'standard-skill-install'
      });
      const active = await call(
        'POST',
        `/api/v1/standard-plugins/installations/${installation.id}/enable`,
        { expectedControlVersion: installation.controlVersion }
      );
      expect(active.observedState).toBe('active');
      const catalog = await call('GET', '/api/v1/skill/standard-packages');
      expect(catalog.data[0]).toMatchObject({
        packageId: imported.revision.packageId,
        availability: 'published',
        skillId: expect.any(String),
        revisionId: expect.any(String),
        publicationDigest: expect.stringMatching(/^sha256:/)
      });
      const skill = await call('GET', `/api/v1/skill/detail?id=${catalog.data[0].skillId}`);
      expect(skill).toMatchObject({
        status: 'active',
        latestRevisionId: catalog.data[0].revisionId
      });
      const listed = await call('GET', '/api/v1/skill');
      expect(listed.data).toContainEqual(
        expect.objectContaining({
          id: skill.id,
          latestPublicationDigest: catalog.data[0].publicationDigest
        })
      );
      const importedV2 = await call('POST', '/api/v1/standard-plugins/imports', {
        idempotencyKey: 'standard-skill-import-v2',
        expectedHeadDigest: imported.revision.digest,
        files: [
          {
            path: 'plugin.json',
            contentBase64: Buffer.from(
              JSON.stringify({ $schema: pluginSchema, name: 'standard-skill', version: '2.0.0' })
            ).toString('base64')
          },
          {
            path: 'skills/hello/SKILL.md',
            contentBase64: Buffer.from(
              '---\nname: hello\ndescription: Friendly standard skill v2\n---\nNew instructions.'
            ).toString('base64')
          }
        ]
      });
      const versions = await call('GET', '/api/v1/skill/standard-packages');
      expect(versions.data).toHaveLength(2);
      expect(versions.data[0]).toMatchObject({
        packageId: imported.revision.packageId,
        availability: 'published',
        publicationDigest: catalog.data[0].publicationDigest
      });
      expect(versions.data[1]).toMatchObject({
        packageId: importedV2.revision.packageId,
        availability: 'package-only'
      });
      const disabled = await call(
        'POST',
        `/api/v1/standard-plugins/installations/${installation.id}/disable`,
        { expectedControlVersion: active.controlVersion }
      );
      expect(disabled.observedState).toBe('installed_disabled');
      expect(
        (await call('GET', '/api/v1/skill/standard-packages')).data.find(
          (item: { packageId: string }) => item.packageId === imported.revision.packageId
        )
      ).toBeUndefined();
      expect((await call('GET', '/api/v1/skill')).data).toContainEqual(
        expect.objectContaining({ id: skill.id, latestRevisionRevoked: true })
      );
      expect(
        (await call('GET', '/api/v1/skill')).data.find(
          (item: { id: string }) => item.id === skill.id
        )
      ).not.toHaveProperty('latestPublicationDigest');
      const revision = await call(
        'GET',
        `/api/v1/skill/revisions/detail?id=${catalog.data[0].revisionId}`
      );
      expect(revision.revoked).toBe(true);
    } finally {
      try {
        await api?.app.close();
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        await rm(artifactDir, { recursive: true, force: true });
      }
    }
  },
  120_000
);
