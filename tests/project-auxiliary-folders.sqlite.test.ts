import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { projectIdSchema } from '@keeco/contracts';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('binds project grants to the selected directories and the live project revision', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-grants-')));
  const db = await SqliteDatabase.open(join(root, 'test.db'));
  const folder = async (name: string) => {
    const path = join(root, name);
    await mkdir(path);
    const { dev, ino } = await stat(path);
    return { path, device: String(dev), inode: String(ino) };
  };
  const validate = async () => {};
  try {
    const { tenantId, userId } = await ensureTestLocalOwner(db);
    const actor = { tenantId, userId };
    await openSqliteSessionStore(db);
    const projects = await openSqliteProjects(db);
    const main = await folder('main');
    const reference = { ...(await folder('reference')), access: 'read' as const };
    const output = { ...(await folder('output')), access: 'write' as const };
    const selected = { ...main, auxiliaryFolders: [reference, output] };
    const input = { name: 'Example', description: '', commandKey: 'create' };
    const created = await projects.create(actor, input, selected);
    const { id, revision } = created;
    const [first, second] = created.auxiliaryFolders!;
    expect(created.auxiliaryFolders).toEqual([
      { id: projectIdSchema.parse(first!.id), path: reference.path, access: 'read' },
      { id: projectIdSchema.parse(second!.id), path: output.path, access: 'write' }
    ]);
    expect(await projects.create(actor, input, selected)).toEqual(created);
    await expect(projects.create(actor, input, main)).rejects.toMatchObject({
      code: 'project_conflict'
    });
    await expect(
      projects.create(actor, { ...input, commandKey: 'new' }, selected)
    ).rejects.toMatchObject({ code: 'project_conflict' });
    const reopened = await openSqliteProjects(db);
    expect((await reopened.list(actor)).projects).toEqual([created]);
    const saved = (await reopened.localFolder(actor, id))!.auxiliaryFolders;
    expect(saved).toEqual([
      { ...reference, id: first!.id },
      { ...output, id: second!.id }
    ]);
    await expect(
      reopened.setAuxiliaryFolders(
        actor,
        id,
        revision,
        [{ ...saved[0]!, inode: output.inode }],
        validate
      )
    ).rejects.toMatchObject({ code: 'project_conflict' });
    const updated = await reopened.setAuxiliaryFolders(
      actor,
      id,
      revision,
      [{ ...saved[1]!, access: 'read' }],
      validate
    );
    expect(updated.folderRevision).toBe(created.folderRevision);
    expect(updated.auxiliaryFolders).toEqual([{ ...second, access: 'read' }]);
    await expect(
      reopened.setAuxiliaryFolders(actor, id, revision, saved, validate)
    ).rejects.toMatchObject({ code: 'project_conflict' });
    await expect(
      reopened.setAuxiliaryFolders(actor, id, updated.revision, [], async () => {
        await projects.update(actor, id, {
          ...input,
          expectedRevision: updated.revision,
          lifecycle: 'archived'
        });
      })
    ).rejects.toMatchObject({ code: 'project_conflict' });
    const archived = await projects.get(actor, id);
    expect(archived.auxiliaryFolders).toEqual(updated.auxiliaryFolders);
    await expect(
      reopened.setAuxiliaryFolders(actor, id, archived.revision, [], validate)
    ).rejects.toMatchObject({ code: 'project_archived' });
    const active = await projects.update(actor, id, {
      ...input,
      expectedRevision: archived.revision,
      lifecycle: 'active'
    });
    const moved = await projects.setLocalFolder(
      actor,
      id,
      active.revision,
      await folder('moved'),
      validate
    );
    expect(moved.auxiliaryFolders).toEqual(updated.auxiliaryFolders);
    const unlinked = await projects.setLocalFolder(actor, id, moved.revision, null, validate);
    expect(unlinked.auxiliaryFolders).toBeUndefined();
    expect(await projects.localFolder(actor, id)).toBeNull();
    const legacy = { ...input, commandKey: 'main-only' };
    const original = await projects.create(actor, legacy, main);
    await db.query('ALTER TABLE projects DROP COLUMN auxiliary_folders');
    await db.query("DELETE FROM keeco_schema_versions WHERE domain='project-auxiliary-folders'");
    await db.query("DELETE FROM keeco_domain_migrations WHERE domain='project-auxiliary-folders'");
    const migrated = await openSqliteProjects(db);
    expect(await migrated.create(actor, legacy, { ...main, auxiliaryFolders: [] })).toEqual(
      original
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
