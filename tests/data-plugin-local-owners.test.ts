import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { MemoryCommands } from '@keeco/memory';
import { openSqliteSkillStore, SkillService, PersonalSkillOwner } from '@keeco/skills';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import { SqliteFileCatalog } from '../packages/files/src/sqlite.js';
import { DataOwners, documentResources, type DataInvocation } from '@keeco/plugins/data';
import { openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { openUnifiedDataStore } from './helpers/local-stores.js';
let root: string, db: SqliteDatabase;
let subjectId: string, tenantId: string;
let actor: { tenantId: string; userId: string };
let request: { tenantId: string; userId: string; sessionId: null };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-owners-'));
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  subjectId = owner.ownerId;
  tenantId = owner.tenantId;
  actor = { tenantId, userId: owner.userId };
  request = { ...actor, sessionId: null };
});
afterEach(async () => {
  await db?.close();
  await rm(root, { recursive: true, force: true });
});
async function reopen() {
  await db.close();
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
}
it('original skills owner publishes and reads after restart with CAS and private owner authorization', async () => {
  const owner = async () =>
    new PersonalSkillOwner(
      new SkillService(await openSqliteSkillStore(db)),
      async (id: string) => ({ subjectId: id, tenantId })
    );
  let skills = await owner();
  const first = await skills.create(subjectId, {
    name: '金额统计',
    instruction: '先关联合同，再按币种汇总。'
  });
  await reopen();
  skills = await owner();
  const read = await skills.read(subjectId, first.id);
  expect(JSON.stringify(read.instruction)).toContain('先关联合同');
  const next = await skills.update(subjectId, {
    id: first.id,
    expectedRevisionId: read.skill.latestRevisionId!,
    instruction: '先检查重复合同，再按币种汇总。'
  });
  expect(next.revision.revisionNumber).toBe(2);
  await expect(
    skills.update(subjectId, {
      id: first.id,
      expectedRevisionId: read.skill.latestRevisionId!,
      instruction: 'stale'
    })
  ).rejects.toMatchObject({ code: 'skill_conflict' });
  await expect(skills.read(newEntityId(), first.id)).rejects.toMatchObject({
    code: 'skill_not_found'
  });
  await expect(
    skills.update(newEntityId(), {
      id: first.id,
      expectedRevisionId: next.revision.id,
      instruction: 'attack'
    })
  ).rejects.toMatchObject({ code: 'skill_not_found' });
});
async function files() {
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  await openSqliteArtifactMetaStore(db);
  return { catalog: await SqliteFileCatalog.open(db, documents), documents };
}
it('file create/copy commits effects and receipt atomically, retries after restart never duplicate', async () => {
  let { catalog } = await files();
  const command = {
    commandId: 'create',
    expectedVersion: await catalog.version(actor),
    operation: { action: 'create-file' as const, name: '合同.md', parentId: null }
  };
  const created = await catalog.command(actor, command);
  await reopen();
  ({ catalog } = await files());
  expect(await catalog.command(actor, command)).toEqual(created);
  expect(await catalog.lookupReceipt(actor, 'create')).toEqual(created);
  expect(await catalog.lookupReceipt({ ...actor, userId: newEntityId() }, 'create')).toBeNull();
  const copy = {
    commandId: 'copy',
    expectedVersion: await catalog.version(actor),
    operation: {
      action: 'copy' as const,
      source: { kind: 'document' as const, id: created.id! },
      parentId: null,
      name: '合同副本.md'
    }
  };
  const copied = await catalog.command(actor, copy);
  await reopen();
  ({ catalog } = await files());
  expect(await catalog.command(actor, copy)).toEqual(copied);
  expect((await db.query('SELECT DISTINCT document_id FROM document_revisions')).rows).toHaveLength(
    2
  );
  await expect(catalog.command(actor, { ...command, commandId: 'new' })).rejects.toThrow(
    '版本已变化'
  );
  await expect(
    catalog.command(actor, { ...command, operation: { ...command.operation, name: '其他.md' } })
  ).rejects.toThrow('命令标记');
});
it('preview detects original document edits even when catalog revision is unchanged', async () => {
  const { catalog, documents } = await files();
  const created = await catalog.command(actor, {
    commandId: 'create',
    expectedVersion: await catalog.version(actor),
    operation: { action: 'create-file', name: 'doc.md', parentId: null }
  });
  const expectedVersion = await catalog.version(actor);
  const old = await documents.readDocument(actor, created.id!, 0),
    content = Buffer.from('Changed by owner');
  await documents.commitBatch(actor, created.id!, {
    expectedVersion: 1,
    revision: { ...old, version: 2, content, digest: documentDigest(content) },
    proposals: [],
    receipt: { key: 'edit', digest: documentDigest(content), response: {} }
  });
  await expect(
    catalog.command(actor, {
      commandId: 'rename',
      expectedVersion,
      operation: { action: 'rename', source: { kind: 'document', id: created.id! }, name: 'new.md' }
    })
  ).rejects.toThrow('版本已变化');
  expect(await catalog.lookupReceipt(actor, 'rename')).toBeNull();
});

it('routes the unified store intent to the memory command port and the real skill owner, not private data copies', async () => {
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  const invocation: DataInvocation = {
    subjectId,
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'a'.repeat(64),
    signal: new AbortController().signal
  };
  const commands: Parameters<MemoryCommands['command']>[] = [];
  const memory: MemoryCommands = {
    command: async (...args) => {
      commands.push(args);
      return { id: newEntityId(), revision: 1, replayed: false };
    }
  };
  const skills = new PersonalSkillOwner<DataInvocation>(
    new SkillService(await openSqliteSkillStore(db)),
    async (i) => (i.subjectId === subjectId ? { subjectId, tenantId } : null)
  );
  const data = await openUnifiedDataStore(
    db,
    documentResources(documents, async () => actor),
    {
      embed: async () => {
        throw Error('not used');
      },
      plan: async () => {
        throw Error('not used');
      }
    },
    {
      authorize: async (i) => {
        if (i.subjectId !== subjectId) throw Error('denied');
      }
    }
  );
  const owners = new DataOwners(data, memory, skills, async () => request);
  await owners.store(invocation, {
    surface: 'memory',
    text: '偏好两位小数',
    forget: false,
    commandId: 'unified-memory'
  });
  const saved = await owners.store(invocation, {
    surface: 'skill',
    name: '统计方法',
    instruction: '关联后按币种求和'
  });
  expect(saved.surface).toBe('skill');
  expect(commands).toEqual([
    [request, { scope: 'personal', text: '偏好两位小数', forget: false }, 'unified-memory']
  ]);
  expect((await db.query('SELECT * FROM skill_owner_state')).rows).toHaveLength(1);
  expect((await db.query('SELECT * FROM data_generations')).rows).toHaveLength(0);
});
it('rolls back owner effects and receipt together when SQLite rejects the commit', async () => {
  const { catalog } = await files();
  await db.query(
    "CREATE TRIGGER fail_receipt BEFORE INSERT ON file_command_receipts BEGIN SELECT RAISE(ABORT,'injected-disk-failure'); END"
  );
  const command = {
    commandId: 'fault',
    expectedVersion: await catalog.version(actor),
    operation: { action: 'create-file' as const, name: 'new.md', parentId: null }
  };
  await expect(catalog.command(actor, command)).rejects.toThrow();
  expect((await db.query('SELECT DISTINCT document_id FROM document_revisions')).rows).toHaveLength(
    0
  );
  expect(await catalog.lookupReceipt(actor, 'fault')).toBeNull();
  await db.query('DROP TRIGGER fail_receipt');
  const outcomes = await Promise.all([
    catalog.command(actor, command),
    catalog.command(actor, command)
  ]);
  expect(outcomes[0]).toEqual(outcomes[1]);
  expect((await db.query('SELECT DISTINCT document_id FROM document_revisions')).rows).toHaveLength(
    1
  );
});
