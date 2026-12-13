import { skillAuthorityOf } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import {
  SkillImportService,
  SkillService,
  openSqliteSkillStore,
  sha256Digest
} from '@keeco/skills';
import { SqliteDatabase } from '@keeco/storage';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerSkillRoutes } from '../apps/api/src/skill.js';

const importedBody = '---\nname: imported\ndescription: Original\n---\nRead files.';

describe('skill import origin derivation', () => {
  let directory: string;
  let db: SqliteDatabase;
  let app: FastifyInstance;
  let service: SkillService;
  const tenantId = 'isolated-owner';
  const accountId = newEntityId();
  const sessionId = newEntityId();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-skill-import-origin-'));
    db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
    service = new SkillService(await openSqliteSkillStore(db));
    app = Fastify();
    registerSkillRoutes(app, {
      service,
      authorize: async () => true,
      resolveActor: () => ({ tenantId, userId: 'author' }),
      authoringPrincipal: () => ({
        kind: 'account',
        accountId,
        proof: { kind: 'session', sessionId },
        scope: { tenantId, userId: 'author' }
      })
    });
  });

  afterAll(async () => {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const listRow = async (id: string) => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/skill' });
    expect(response.statusCode).toBe(200);
    return response.json().data.find((row: { id: string }) => row.id === id);
  };

  it('records import provenance on the revision and derives origin imported', async () => {
    const importer = new SkillImportService(service, async () => importedBody);
    const registered = await importer.import(tenantId, 'author', {
      owner: 'example',
      slug: 'imported'
    });
    const revision = await service.getRevision(tenantId, registered.revisionId);
    expect(revision.importedSource).toMatchObject({
      schemaVersion: 1,
      market: 'github',
      sourceUrl: 'https://raw.githubusercontent.com/example/imported/main/SKILL.md'
    });
    expect(revision.importedSource?.sourceDigest).toBe(registered.sourceDigest);
    const authority = skillAuthorityOf(service);
    expect((await authority.getRevision(tenantId, revision.id)).sourceTrust).toBe('hub');
    expect((await authority.getInstruction(tenantId, revision.id)).sourceTrust).toBe('hub');

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/skill/revisions/detail?id=${registered.revisionId}`
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().importedSource).toMatchObject({ market: 'github' });

    const row = await listRow(registered.projectId);
    expect(row.origin).toBe('imported');
  });

  it('keeps origin imported after a manual edit replaces the imported head', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/skill',
      payload: { key: 'project.files', instruction: 'Read files.' }
    });
    expect(created.statusCode).toBe(201);
    expect((await listRow(created.json().id)).origin).toBe('authored');

    const importer = new SkillImportService(service, async () => importedBody);
    const registered = await importer.import(tenantId, 'author', {
      owner: 'example',
      slug: 'edited-import'
    });
    const edited = await app.inject({
      method: 'POST',
      url: `/api/v1/skill/revisions?id=${registered.projectId}`,
      payload: {
        manifest: {
          instructionTemplate: 'Edited instruction.',
          inputSchemaDigest: sha256Digest('{}'),
          outputSchemaDigest: sha256Digest('{}'),
          operations: ['execute']
        },
        expectedLatestRevisionId: registered.revisionId
      }
    });
    expect(edited.statusCode, `body: ${edited.body}`).toBe(201);
    expect(edited.json().revisionNumber).toBe(2);
    expect(edited.json().importedSource).toBeUndefined();
    const head = await service.getRevision(tenantId, edited.json().id);
    expect(head.importedSource ?? null).toBeNull();
    expect((await listRow(registered.projectId)).origin).toBe('imported');
  });
});
