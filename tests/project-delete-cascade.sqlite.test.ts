import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const folder = async (root: string, name: string) => {
  const path = join(root, name);
  await mkdir(path);
  const { dev, ino } = await stat(path);
  return { path, device: String(dev), inode: String(ino) };
};

it('previews and hard-deletes a project with its sessions, facts and ladder-created folder claim', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-delete-')));
  const db = await SqliteDatabase.open(join(root, 'test.db'));
  try {
    const { tenantId, userId } = await ensureTestLocalOwner(db);
    const actor = { tenantId, userId };
    await openSqliteSessionStore(db);
    await SqliteRunStore.open(db);
    const projects = await openSqliteProjects(db);
    const sessions = await openSqliteSessionStore(db);

    // Ladder-created folder: deletable. Chooser folder: keeps its disk folder.
    const ladderFolder = await folder(root, 'ladder-workspace');
    const chosenFolder = await folder(root, 'chosen-workspace');
    const ladder = await projects.create(
      actor,
      { name: 'Ladder', description: '', commandKey: 'ladder' },
      ladderFolder,
      undefined,
      'd-drive'
    );
    const chosen = await projects.create(
      actor,
      { name: 'Chosen', description: '', commandKey: 'chosen' },
      chosenFolder,
      undefined,
      'user-selected'
    );
    const plain = await projects.create(actor, {
      name: 'Plain',
      description: '',
      commandKey: 'plain'
    });

    const linkSession = async (projectId: string, title: string) => {
      const record = await sessions.createSession({
        sessionId: newEntityId(),
        tenantId,
        workspaceId: 'isolated-delete',
        ownerType: 'human',
        ownerId: userId,
        title,
        now: new Date('2026-12-17T00:00:00.000Z')
      });
      await projects.assign(actor, record.id, projectId, record.revision);
      return record.id;
    };
    const ladderSessions = [
      await linkSession(ladder.id, 'one'),
      await linkSession(ladder.id, 'two')
    ] as [string, string];
    await linkSession(chosen.id, 'chosen session');

    // Attachment records and item facts the cascade must clear with the sessions.
    await db.query(
      `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,attachment_version_ids,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        newEntityId(),
        ladderSessions[0],
        tenantId,
        0,
        'human',
        userId,
        'message',
        'hello',
        JSON.stringify(['a1', 'a2', 'a3']),
        'succeeded',
        1,
        1
      ]
    );
    await db.query(
      `INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at)
       VALUES(?,?,?,?,?,?)`,
      [newEntityId(), ladderSessions[0], tenantId, 'message', '{}', 1]
    );
    await db.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,session_id,run_role,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        newEntityId(),
        tenantId,
        'isolated-delete',
        'human',
        'busy-run',
        'busy-run',
        'running',
        '{}',
        '{}',
        '{}',
        0,
        'none',
        'idle',
        ladderSessions[1],
        'root',
        '2026-12-17T00:00:00.000Z',
        '2026-12-17T00:00:00.000Z'
      ]
    );

    const preview = await projects.deletePreview(actor, ladder.id);
    expect(preview).toEqual({
      sessions: 2,
      attachments: 3,
      workspaceFolder: ladderFolder.path
    });
    expect((await projects.deletePreview(actor, chosen.id)).workspaceFolder).toBeNull();

    // A still-busy run fences the deletion until the run settles.
    await expect(
      projects.remove(actor, ladder.id, { expectedRevision: ladder.revision })
    ).rejects.toMatchObject({ code: 'project_busy' });
    await db.query('UPDATE agent_runs SET status=? WHERE session_id=?', [
      'succeeded',
      ladderSessions[1]
    ]);

    await expect(
      projects.remove(actor, ladder.id, { expectedRevision: ladder.revision + 5 })
    ).rejects.toMatchObject({ code: 'project_conflict' });

    const receipt = await projects.remove(actor, ladder.id, {
      expectedRevision: ladder.revision
    });
    expect(receipt).toEqual({ workspaceFolder: ladderFolder.path });
    // The host removes the folder after the records; the store only claims it.
    expect((await stat(ladderFolder.path)).isDirectory()).toBe(true);

    await expect(projects.get(actor, ladder.id)).rejects.toMatchObject({
      code: 'project_denied'
    });
    expect(
      (
        await db.query('SELECT count(*) AS total FROM sessions WHERE id IN (?,?)', [
          ladderSessions[0],
          ladderSessions[1]
        ])
      ).rows[0]!['total']
    ).toBe(0);
    expect(
      (
        await db.query('SELECT count(*) AS total FROM project_sessions WHERE project_id=?', [
          ladder.id
        ])
      ).rows[0]!['total']
    ).toBe(0);
    expect(
      (
        await db.query('SELECT count(*) AS total FROM session_inputs WHERE session_id=?', [
          ladderSessions[0]
        ])
      ).rows[0]!['total']
    ).toBe(0);
    expect(
      (
        await db.query('SELECT count(*) AS total FROM session_items WHERE session_id=?', [
          ladderSessions[0]
        ])
      ).rows[0]!['total']
    ).toBe(0);
    // The chosen folder's project survives with its session and disk folder.
    expect((await projects.get(actor, chosen.id)).id).toBe(chosen.id);
    expect((await stat(chosenFolder.path)).isDirectory()).toBe(true);

    // Deleting the chooser-bound project never claims its folder.
    const chosenReceipt = await projects.remove(actor, chosen.id, {
      expectedRevision: chosen.revision
    });
    expect(chosenReceipt).toEqual({ workspaceFolder: null });
    expect((await stat(chosenFolder.path)).isDirectory()).toBe(true);
    await expect(projects.get(actor, chosen.id)).rejects.toMatchObject({
      code: 'project_denied'
    });
    expect((await projects.get(actor, plain.id)).id).toBe(plain.id);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
