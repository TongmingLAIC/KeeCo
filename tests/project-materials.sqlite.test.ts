import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { createProjectToolsAccess } from '@keeco/execution-plane';
import type { RunRecord } from '@keeco/agent-runtime';
import { documentDigest } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { applyProjectMaterialsSchema } from '@keeco/local-schema';
import {
  migrateIsoTimestamps,
  sessionRuntimeTools,
  SqlProjectMaterials,
  sqliteProjects
} from '@keeco/plugins/sessions';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

let runtime: PersonalLocalRuntime, root: string;
let actor: { tenantId: string; userId: string };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-project-materials-'));
  const key = randomBytes(32);
  runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'project_materials_test'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'project-materials-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'project-materials-test', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await runtime.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'materials-test' });
  actor = { tenantId: login.owner.tenantId, userId: login.owner.userId };
});
afterAll(async () => {
  await runtime?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const commit = async (documentId: string, content: string, key: string) => {
  const documents = runtime.runtime.context.document.store;
  const bytes = Buffer.from(content);
  await documents.transact(actor, documentId, key, documentDigest(bytes), async (tx) => {
    await tx.commit({
      id: documentId,
      version: tx.current().version + 1,
      content: bytes,
      digest: documentDigest(bytes),
      format: 'markdown',
      sourceName: 'Brief.md'
    });
    return null;
  });
};

it('pins, repins and removes owned materials and refuses other principals', async () => {
  const db = runtime.runtime.context.sqliteDatabase;
  const projects = sqliteProjects(db);
  const project = await projects.create(actor, {
    name: '资料项目',
    description: '',
    commandKey: 'materials-project'
  });
  const materials = new SqlProjectMaterials(projects);
  const documentId = newEntityId();
  await commit(documentId, 'Original', 'v1');
  const resolve = (id: string) => runtime.runtime.context.document.store.readDocument(actor, id, 0);
  const input = { documentId, commandKey: 'pin' };
  const added = await materials.add(actor, project.id, input, resolve);
  expect(added).toMatchObject({ pinnedVersion: 1, source: 'current', lifecycle: 'active' });
  expect(await materials.add(actor, project.id, input, resolve)).toEqual(added);
  await expect(
    materials.add(actor, project.id, { documentId: newEntityId(), commandKey: 'pin' }, resolve)
  ).rejects.toMatchObject({ code: 'project_conflict' });
  await commit(documentId, 'Second', 'v2');
  expect(await materials.list(actor, project.id)).toEqual([
    { ...added, source: 'revised', currentVersion: 2 }
  ]);
  const repinned = await materials.add(
    actor,
    project.id,
    { documentId, commandKey: 'repin' },
    resolve
  );
  expect(repinned).toMatchObject({ id: added.id, pinnedVersion: 2, source: 'current' });

  await materials.remove(actor, project.id, added.id);
  await materials.remove(actor, project.id, added.id);
  const [removed] = await materials.list(actor, project.id);
  expect(removed).toMatchObject({ id: added.id, lifecycle: 'removed' });
  expect(Date.parse(removed!.removedAt!)).not.toBeNaN();
  await expect(materials.remove(actor, project.id, newEntityId())).rejects.toMatchObject({
    code: 'project_denied'
  });

  const stranger = { tenantId: actor.tenantId, userId: newEntityId() };
  await expect(materials.list(stranger, project.id)).rejects.toMatchObject({
    code: 'project_denied'
  });
  await expect(
    materials.add(stranger, project.id, { documentId, commandKey: 'stranger' }, resolve)
  ).rejects.toMatchObject({ code: 'project_denied' });
});

it('searches only the owner’s other project sessions and resolves materials through the session', async () => {
  const db = runtime.runtime.context.sqliteDatabase;
  const projects = sqliteProjects(db);
  const project = await projects.create(actor, {
    name: '检索项目',
    description: '',
    commandKey: 'search-project'
  });
  const store = runtime.runtime.context.personalLocalSessions.store;
  const session = (title: string) =>
    store.createSession({
      sessionId: newEntityId(),
      tenantId: actor.tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: actor.userId,
      title,
      now: new Date(),
      management: { commandKey: `session-${title}`, projectId: project.id }
    });
  const current = await session('当前');
  const other = await session('其他');
  const item = async (kind: string, payload: object, seq: number) => {
    const id = newEntityId();
    await db.query(
      `INSERT INTO session_items(id,session_id,tenant_id,kind,audience,through_seq,payload,updated_at)
        VALUES(?,?,?,?,'members',?,?,?)`,
      [id, other.id, actor.tenantId, kind, seq, JSON.stringify(payload), new Date().toISOString()]
    );
    return id;
  };
  const user = await item('user_message', { text: '预算 50% 完成' }, 1);
  await item('agent_message', { detail: '无关内容' }, 2);
  const materials = new SqlProjectMaterials(projects);
  const result = await materials.searchSessions(actor, current.id, '50% 完成', 10);
  expect(result).toMatchObject({
    project: { id: project.id, name: '检索项目' },
    hits: [{ sessionId: other.id, itemId: user, kind: 'user_message', excerpt: '预算 50% 完成' }]
  });
  expect(
    await materials.searchSessions(
      { tenantId: actor.tenantId, userId: newEntityId() },
      current.id,
      '预算'
    )
  ).toBeNull();
  expect(await materials.searchSessions(actor, newEntityId(), '预算')).toBeNull();

  const documentId = newEntityId();
  await commit(documentId, 'Pinned', 'pinned');
  const material = await materials.add(
    actor,
    project.id,
    { documentId, commandKey: 'search-material' },
    (id) => runtime.runtime.context.document.store.readDocument(actor, id, 0)
  );
  const access = createProjectToolsAccess(materials, runtime.runtime.context.document.store);
  const tool = sessionRuntimeTools({
    resolve: () => ({ readProjectMaterial: access.readMaterial }) as never,
    interactions: []
  }).find((entry) => entry.id === 'session.resource.read')!;
  const readPinned = () =>
    tool.run(
      tool.schema.parse({ materialId: material.id }),
      {
        workspaceId: 'default',
        input: {
          principal: { tenantId: actor.tenantId, subject: { kind: 'user', id: actor.userId } },
          sessionContext: { sessionId: current.id }
        }
      } as RunRecord,
      undefined,
      { callId: 'read-fixed-material' }
    );
  await commit(documentId, 'Changed', 'later');
  await expect(readPinned()).resolves.toMatchObject({
    text: 'Pinned',
    source: 'revised',
    pinnedVersion: 1
  });
  expect(await materials.forRead(actor, current.id, material.id)).toEqual({
    project: { id: project.id, lifecycle: 'active' },
    material: {
      id: material.id,
      documentId,
      pinnedVersion: 1,
      pinnedDigest: material.pinnedDigest,
      format: 'markdown',
      title: 'Brief.md'
    }
  });
  expect(
    await materials.forRead({ ...actor, userId: newEntityId() }, current.id, material.id)
  ).toBeNull();
  await materials.remove(actor, project.id, material.id);
  await expect(readPinned()).rejects.toThrow('material_removed');
  expect(await materials.forRead(actor, current.id, material.id)).toEqual({
    unavailable: 'material_removed'
  });
});

it('converts legacy epoch timestamps and reopens', async () => {
  const db = runtime.runtime.context.sqliteDatabase;
  const projects = sqliteProjects(db);
  const project = await projects.create(actor, {
    name: '旧资料',
    description: '',
    commandKey: 'legacy-materials'
  });
  const kept = (await db.query('SELECT * FROM project_materials')).rows;
  const receipts = (await db.query('SELECT * FROM project_material_commands')).rows;
  await db.query('DROP TABLE project_material_commands');
  await db.query('DROP TABLE project_materials');
  await db.query(
    `CREATE TABLE project_materials(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),document_id TEXT NOT NULL,pinned_version INTEGER NOT NULL,pinned_digest TEXT NOT NULL,format TEXT NOT NULL,title TEXT NOT NULL,added_by TEXT NOT NULL,added_at INTEGER NOT NULL,removed_at INTEGER,UNIQUE(tenant_id,project_id,document_id))`
  );
  await db.query(
    `CREATE TABLE project_material_commands(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,digest TEXT NOT NULL,material_id TEXT NOT NULL REFERENCES project_materials(id),PRIMARY KEY(tenant_id,owner_user_id,command_key))`
  );
  for (const row of kept)
    await db.query(
      `INSERT INTO project_materials(id,tenant_id,project_id,document_id,pinned_version,pinned_digest,format,title,added_by,added_at,removed_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        ...[
          'id',
          'tenant_id',
          'project_id',
          'document_id',
          'pinned_version',
          'pinned_digest',
          'format',
          'title',
          'added_by'
        ].map((column) => row[column] ?? null),
        Date.parse(String(row.added_at)),
        row.removed_at === null ? null : Date.parse(String(row.removed_at))
      ]
    );
  for (const row of receipts)
    await db.query(
      'INSERT INTO project_material_commands VALUES(?,?,?,?,?)',
      ['tenant_id', 'owner_user_id', 'command_key', 'digest', 'material_id'].map(
        (column) => row[column] ?? null
      )
    );
  const legacy = { id: newEntityId(), at: Date.UTC(2026, 0, 2, 3, 4, 5, 678) };
  await db.query(
    `INSERT INTO project_materials(id,tenant_id,project_id,document_id,pinned_version,pinned_digest,format,title,added_by,added_at,removed_at)
      VALUES(?,?,?,?,1,'digest','markdown','旧资料',?,?,NULL)`,
    [legacy.id, actor.tenantId, project.id, newEntityId(), actor.userId, legacy.at]
  );
  for (const table of ['keeco_schema_versions', 'keeco_domain_migrations'])
    await db.query(
      `DELETE FROM ${table} WHERE domain IN ('project-material-timestamps','project-material-catalog')`
    );

  await applyProjectMaterialsSchema(db, migrateIsoTimestamps);
  await applyProjectMaterialsSchema(db, migrateIsoTimestamps);
  const materials = new SqlProjectMaterials(projects);
  expect(await materials.list(actor, project.id)).toEqual([
    expect.objectContaining({
      id: legacy.id,
      addedAt: new Date(legacy.at).toISOString(),
      source: 'missing'
    })
  ]);
  const restored = (await db.query('SELECT * FROM project_materials ORDER BY id')).rows;
  expect(restored).toHaveLength(kept.length + 1);
  expect(restored).toEqual(
    expect.arrayContaining([...kept, expect.objectContaining({ id: legacy.id, kind: 'document' })])
  );
  expect((await db.query('SELECT * FROM project_material_commands')).rows).toEqual(receipts);
  expect(
    (
      await db.query(
        "SELECT count(*) AS n FROM project_materials WHERE typeof(added_at)<>'text' OR (removed_at IS NOT NULL AND typeof(removed_at)<>'text')"
      )
    ).rows[0]
  ).toEqual({ n: 0 });
});
