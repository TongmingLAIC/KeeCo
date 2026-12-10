import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import {
  SqliteProjectMaterials,
  SqliteProjects,
  SqliteSessionStore,
  SqliteRunBindingPort
} from '@keeco/plugins/sessions';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Optional project-scoped stores: the real materials migration plus the local file roots. */
async function openOptionalProjectStores(db: Awaited<ReturnType<typeof SqliteDatabase.open>>) {
  await SqliteProjectMaterials.open(db, {
    readDocument: async () => {
      throw new Error('unexpected material read');
    }
  });
  await db.migrate('project-delete-local-files', 1, [
    {
      script: true,
      sql: `CREATE TABLE IF NOT EXISTS local_coding_roots(id TEXT PRIMARY KEY,
        project_id TEXT UNIQUE REFERENCES projects(id), owner_id TEXT, path TEXT, device TEXT, inode TEXT,
        CHECK((project_id IS NOT NULL AND id=project_id AND owner_id IS NULL AND path IS NULL)
          OR (project_id IS NULL AND owner_id IS NOT NULL AND path IS NOT NULL AND device IS NOT NULL AND inode IS NOT NULL)),
        UNIQUE(owner_id,path,device,inode));
      CREATE TABLE IF NOT EXISTS session_coding_folders(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        root_id TEXT NOT NULL REFERENCES local_coding_roots(id));
      CREATE TABLE IF NOT EXISTS local_code_files(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES local_coding_roots(id),path TEXT NOT NULL,
        digest TEXT NOT NULL,version INTEGER NOT NULL,lifecycle TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(project_id,path));`
    }
  ]);
}

/** One isolated throwaway database per test; no acceptance run touches a daily store. */
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-project-delete-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const sessions = new SqliteSessionStore(db, new SqliteRunBindingPort(db));
  await sessions.initialize();
  await SqliteRunStore.open(db);
  const projects = await SqliteProjects.open(db);
  await openOptionalProjectStores(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const query = (sql: string, params: import('@keeco/storage').SqliteValue[] = []) =>
    db.query(sql, params);
  const scalar = async (sql: string, params: import('@keeco/storage').SqliteValue[] = []) =>
    Number((await query(sql, params)).rows[0]?.total ?? 0);
  const createProject = async (name: string, source?: 'd-drive') =>
    projects.create(
      actor,
      { name, description: '', commandKey: `create-${name}` },
      source ? { path: `D:/workspaces/${name}`, device: '1', inode: '2' } : undefined,
      undefined,
      source
    );
  /** One linked session with one answered message, one attachment reference and one event. */
  const linkSession = async (projectId: string, title: string, attachments = 0) => {
    const id = newEntityId();
    const now = Date.now();
    await query(
      `INSERT INTO sessions(id,tenant_id,workspace_id,owner_type,owner_id,title,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [id, actor.tenantId, 'personal', 'human', actor.userId, title, now, now]
    );
    await query(
      `INSERT INTO session_memberships(id,session_id,tenant_id,principal_type,principal_id,role,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [newEntityId(), id, actor.tenantId, 'human', actor.userId, 'owner', now, now]
    );
    await query(
      `INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at)
       VALUES(?,?,?,?,?,?)`,
      [newEntityId(), id, actor.tenantId, 'message', JSON.stringify({ title }), now]
    );
    await query(
      `INSERT INTO session_events(session_id,seq,event_id,source_kind,source_id,source_event_id,actor_type,actor_id,type,payload,occurred_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        1,
        newEntityId(),
        'human',
        actor.userId,
        newEntityId(),
        'human',
        actor.userId,
        'message.created',
        '{}',
        now
      ]
    );
    // The message's claiming run already ended, so the session holds no unfinished work.
    const runId = `run-${id}`;
    await query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,session_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        runId,
        actor.tenantId,
        'personal',
        'session',
        `key-${runId}`,
        'digest',
        'succeeded',
        '{}',
        '{}',
        '{}',
        0,
        'none',
        'idle',
        id,
        new Date(now).toISOString(),
        new Date(now).toISOString()
      ]
    );
    await query(
      `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,attachment_version_ids,claim,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        newEntityId(),
        id,
        actor.tenantId,
        1,
        'human',
        actor.userId,
        'message',
        JSON.stringify({ text: title }),
        JSON.stringify(
          Array.from({ length: attachments }, (_, index) => `${id}-attachment-${index}`)
        ),
        JSON.stringify({ claimedByRun: runId, adoptedByRun: runId }),
        now,
        now
      ]
    );
    await query(
      `INSERT INTO session_projection_offsets(session_id,source_kind,source_event_id,projection_kind,durable_offset,updated_at)
       VALUES(?,?,?,?,?,?)`,
      [id, 'human', newEntityId(), 'items', 1, now]
    );
    await query(
      'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
      [id, actor.tenantId, projectId, actor.userId, now]
    );
    return id;
  };
  const insertSessionFact = (
    table: string,
    columns: string,
    values: import('@keeco/storage').SqliteValue[]
  ) => query(`INSERT INTO ${table}(${columns}) VALUES(${values.map(() => '?').join(',')})`, values);
  return {
    db,
    projects,
    actor,
    owner,
    scalar,
    query,
    createProject,
    linkSession,
    insertSessionFact
  };
}

it('deletePreview counts sessions, attachment records and reports only ladder-created folders', async () => {
  const w = await world();
  const plain = await w.createProject('Plain project');
  await w.linkSession(plain.id, 'One conversation', 2);
  await w.linkSession(plain.id, 'Another conversation', 1);
  const preview = await w.projects.deletePreview(w.actor, plain.id);
  expect(preview).toEqual({ sessions: 2, attachments: 3, workspaceFolder: null });
  const ladder = await w.projects.create(
    w.actor,
    { name: 'Ladder project', description: '', commandKey: 'create-ladder' },
    { path: 'D:/workspaces/ladder', device: '1', inode: '9' },
    undefined,
    'd-drive'
  );
  await w.linkSession(ladder.id, 'Ladder conversation', 0);
  expect(await w.projects.deletePreview(w.actor, ladder.id)).toEqual({
    sessions: 1,
    attachments: 0,
    workspaceFolder: 'D:/workspaces/ladder'
  });
});

it('remove hard-deletes the project, its sessions with messages and project-scoped rows, and keeps other projects', async () => {
  const w = await world();
  const doomed = await w.createProject('Doomed project');
  const kept = await w.createProject('Kept project');
  const sessionA = await w.linkSession(doomed.id, 'Doomed conversation', 2);
  const sessionB = await w.linkSession(doomed.id, 'Doomed tombstone', 0);
  await w.query("UPDATE sessions SET lifecycle='tombstoned' WHERE id=?", [sessionB]);
  const keptSession = await w.linkSession(kept.id, 'Kept conversation', 1);
  const now = Date.now();
  await w.insertSessionFact(
    'session_goals',
    'id,session_id,tenant_id,objective,status,created_at,updated_at',
    [newEntityId(), sessionA, w.actor.tenantId, 'Finish', 'completed', now, now]
  );
  await w.insertSessionFact(
    'session_questions',
    'tenant_id,session_id,question_id,question,blocking,status,created_at',
    [w.actor.tenantId, sessionA, newEntityId(), 'Proceed?', 'none', 'answered', now]
  );
  await w.insertSessionFact(
    'session_delegations',
    'id,tenant_id,session_id,parent_run_id,kind,task_prompt,result_schema,context,depth,state,created_by_type,created_by_id,created_at,updated_at',
    [
      newEntityId(),
      w.actor.tenantId,
      sessionA,
      'run-parent',
      'task',
      'Do it',
      '{}',
      '{}',
      1,
      'settled',
      'human',
      w.actor.userId,
      now,
      now
    ]
  );
  await w.insertSessionFact(
    'session_delegation_resources',
    'tenant_id,session_id,resource_key,delegation_id',
    [w.actor.tenantId, sessionA, 'fs:/tmp/one', 'delegation-1']
  );
  await w.insertSessionFact(
    'session_aliases',
    'tenant_id,source_kind,source_id,session_id,created_at',
    [w.actor.tenantId, 'mobile', 'alias-1', sessionA, now]
  );
  await w.insertSessionFact(
    'session_submissions',
    'tenant_id,actor_id,submission_token,payload_digest,session_id,input_id,created_at',
    [w.actor.tenantId, w.actor.userId, 'token-1', 'digest-1', sessionA, 'input-1', now]
  );
  await w.insertSessionFact(
    'session_management_creations',
    'tenant_id,owner_user_id,command_key,digest,session_id',
    [w.actor.tenantId, w.actor.userId, 'command-1', 'digest-1', sessionA]
  );
  await w.insertSessionFact(
    'project_materials',
    'id,tenant_id,project_id,document_id,pinned_version,pinned_digest,format,title,added_by,added_at',
    [
      newEntityId(),
      w.actor.tenantId,
      doomed.id,
      newEntityId(),
      1,
      'sha256:0',
      'pdf',
      'Spec',
      w.actor.userId,
      now
    ]
  );
  await w.insertSessionFact('local_coding_roots', 'id,project_id', [doomed.id, doomed.id]);
  await w.insertSessionFact(
    'local_code_files',
    'id,project_id,path,digest,version,lifecycle,updated_at',
    [newEntityId(), doomed.id, 'src/main.ts', 'sha256:0', 1, 'active', new Date(now).toISOString()]
  );

  const { workspaceFolder } = await w.projects.remove(w.actor, doomed.id, {
    expectedRevision: doomed.revision
  });
  expect(workspaceFolder).toBeNull();

  const expectAbsent = async (sql: string, params: import('@keeco/storage').SqliteValue[] = []) =>
    expect(await w.scalar(sql, params)).toBe(0);
  await expectAbsent('SELECT count(*) AS total FROM projects WHERE id=?', [doomed.id]);
  await expectAbsent('SELECT count(*) AS total FROM sessions WHERE id IN (?,?)', [
    sessionA,
    sessionB
  ]);
  await expectAbsent('SELECT count(*) AS total FROM session_items WHERE session_id IN (?,?)', [
    sessionA,
    sessionB
  ]);
  await expectAbsent('SELECT count(*) AS total FROM session_inputs WHERE session_id IN (?,?)', [
    sessionA,
    sessionB
  ]);
  await expectAbsent('SELECT count(*) AS total FROM session_events WHERE session_id IN (?,?)', [
    sessionA,
    sessionB
  ]);
  await expectAbsent(
    'SELECT count(*) AS total FROM session_projection_offsets WHERE session_id IN (?,?)',
    [sessionA, sessionB]
  );
  await expectAbsent('SELECT count(*) AS total FROM session_goals WHERE session_id=?', [sessionA]);
  await expectAbsent('SELECT count(*) AS total FROM session_questions WHERE session_id=?', [
    sessionA
  ]);
  await expectAbsent('SELECT count(*) AS total FROM session_delegations WHERE session_id=?', [
    sessionA
  ]);
  await expectAbsent(
    'SELECT count(*) AS total FROM session_delegation_resources WHERE session_id=?',
    [sessionA]
  );
  await expectAbsent('SELECT count(*) AS total FROM session_aliases WHERE session_id=?', [
    sessionA
  ]);
  await expectAbsent('SELECT count(*) AS total FROM session_submissions WHERE session_id=?', [
    sessionA
  ]);
  await expectAbsent(
    'SELECT count(*) AS total FROM session_management_creations WHERE session_id=?',
    [sessionA]
  );
  await expectAbsent('SELECT count(*) AS total FROM project_sessions WHERE project_id=?', [
    doomed.id
  ]);
  await expectAbsent('SELECT count(*) AS total FROM project_materials WHERE project_id=?', [
    doomed.id
  ]);
  await expectAbsent('SELECT count(*) AS total FROM local_code_files WHERE project_id=?', [
    doomed.id
  ]);
  await expectAbsent('SELECT count(*) AS total FROM local_coding_roots WHERE project_id=?', [
    doomed.id
  ]);
  await expectAbsent('SELECT count(*) AS total FROM project_commands WHERE project_id=?', [
    doomed.id
  ]);

  // Everything outside the deleted project survives untouched.
  expect(await w.scalar('SELECT count(*) AS total FROM projects WHERE id=?', [kept.id])).toBe(1);
  expect(await w.scalar('SELECT count(*) AS total FROM sessions WHERE id=?', [keptSession])).toBe(
    1
  );
  expect(
    await w.scalar('SELECT count(*) AS total FROM session_inputs WHERE session_id=?', [keptSession])
  ).toBe(1);
  expect((await w.projects.list(w.actor)).projects.map((p) => p.id)).toEqual([kept.id]);
});

it('remove refuses a stale revision and an unfinished project, then succeeds once the run ends', async () => {
  const w = await world();
  const project = await w.createProject('Fenced project');
  const sessionId = await w.linkSession(project.id, 'Running conversation', 0);
  const now = new Date().toISOString();
  const insertRun = async (status: string) =>
    w.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,session_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        newEntityId(),
        w.actor.tenantId,
        'personal',
        'session',
        `key-${status}-${sessionId}`,
        'digest',
        status,
        '{}',
        '{}',
        '{}',
        0,
        'none',
        'idle',
        sessionId,
        now,
        now
      ]
    );
  await insertRun('running');
  await expect(
    w.projects.remove(w.actor, project.id, { expectedRevision: project.revision })
  ).rejects.toMatchObject({ code: 'project_busy' });
  expect(await w.scalar('SELECT count(*) AS total FROM projects WHERE id=?', [project.id])).toBe(1);

  await expect(
    w.projects.remove(w.actor, project.id, { expectedRevision: project.revision + 5 })
  ).rejects.toMatchObject({ code: 'project_conflict' });
  expect(await w.scalar('SELECT count(*) AS total FROM projects WHERE id=?', [project.id])).toBe(1);

  await w.query("UPDATE agent_runs SET status='canceled' WHERE session_id=?", [sessionId]);
  const { workspaceFolder } = await w.projects.remove(w.actor, project.id, {
    expectedRevision: project.revision
  });
  expect(workspaceFolder).toBeNull();
  expect(await w.scalar('SELECT count(*) AS total FROM projects WHERE id=?', [project.id])).toBe(0);
  expect(await w.scalar('SELECT count(*) AS total FROM sessions WHERE id=?', [sessionId])).toBe(0);
});

it('remove also deletes an archived project and reports its ladder-created folder for disk cleanup', async () => {
  const w = await world();
  const project = await w.projects.create(
    w.actor,
    { name: 'Archived ladder', description: '', commandKey: 'create-archived-ladder' },
    { path: 'D:/workspaces/archived-ladder', device: '1', inode: '3' },
    undefined,
    'data-root-fallback'
  );
  await w.linkSession(project.id, 'Archived conversation', 0);
  await w.projects.update(w.actor, project.id, {
    name: 'Archived ladder',
    description: '',
    lifecycle: 'archived',
    expectedRevision: project.revision
  });
  const preview = await w.projects.deletePreview(w.actor, project.id);
  expect(preview.workspaceFolder).toBe('D:/workspaces/archived-ladder');
  const { workspaceFolder } = await w.projects.remove(w.actor, project.id, {
    expectedRevision: project.revision + 1
  });
  expect(workspaceFolder).toBe('D:/workspaces/archived-ladder');
  expect(await w.scalar('SELECT count(*) AS total FROM projects WHERE id=?', [project.id])).toBe(0);
});
