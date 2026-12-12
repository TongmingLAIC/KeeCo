import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createProjectFileToolsAccess } from '@keeco/execution-plane';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import {
  ProjectEffectUnconfirmedError,
  ProjectError,
  ProjectFilePreconditionError
} from '@keeco/session/portable';
import { LocalCodeFiles } from '@keeco/plugins/project-files';
import { SqliteDatabase } from '@keeco/storage';
import { LocalFolderRunLedger } from '../apps/api/src/local-folder-write-recovery.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The real local store over a temporary directory; only the revision database is replaced. */
async function localStore() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-effect-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const revisions = new Map<string, Record<string, unknown>>();
  const state = { failing: false };
  const db = {
    coordinate: (_key: string, work: () => Promise<unknown>) => work(),
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT * FROM local_code_files')) {
        const prior = revisions.get(`${params[0]}\u0000${params[1]}`);
        return { rows: prior ? [prior] : [] };
      }
      if (sql.startsWith('SELECT id FROM local_code_files')) return { rows: [{ id: 'revision' }] };
      if (sql.startsWith('INSERT INTO local_code_files')) {
        if (state.failing) throw new Error('database is locked');
        const [id, projectId, path, digest, version, lifecycle, updatedAt] = params as string[];
        revisions.set(`${projectId}\u0000${path}`, {
          id,
          project_id: projectId,
          path,
          digest,
          version,
          lifecycle,
          updated_at: updatedAt
        });
      }
      return { rows: [] };
    }
  };
  const folders = {
    withFolderPermission: (
      _actor: unknown,
      id: string,
      _permission: string,
      work: () => unknown
    ) => {
      expect(id).toBe('project');
      return work();
    },
    access: async () => ({ path: root, validate: async () => {} })
  };
  const files = new LocalCodeFiles(db as never, folders as never);
  const actor = { tenantId: 'tenant', userId: 'owner' } as never;
  const projectId = 'project';
  const put = async (path: string, content: string) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  };
  return { root, files, actor, projectId, state, put };
}

it('a local mutation refused before it changes anything stays a known refusal', async () => {
  const h = await localStore();
  await h.put('dir/a.txt', 'one');
  await h.put('dir/b.txt', 'two');
  const { revision } = await h.files.observeNode(h.actor, h.projectId, 'dir');
  await h.put('dir/b.txt', 'changed after the observation');
  const refusal = await h.files
    .removeNode(h.actor, h.projectId, { path: 'dir', expectedRevision: revision })
    .catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(ProjectError);
  expect(refusal).not.toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect((refusal as ProjectError).code).toBe('project_file_version_conflict');
  expect((await readdir(join(h.root, 'dir'))).sort()).toEqual(['a.txt', 'b.txt']);
});

it('a local mutation that fails after changing the filesystem reports an unconfirmed effect', async () => {
  const h = await localStore();
  await h.put('dir/a.txt', 'one');
  await h.put('dir/b.txt', 'two');
  const { revision } = await h.files.observeNode(h.actor, h.projectId, 'dir');
  h.state.failing = true;
  const failure = await h.files
    .removeNode(h.actor, h.projectId, { path: 'dir', expectedRevision: revision })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect((failure as ProjectEffectUnconfirmedError).cause).toMatchObject({
    message: 'database is locked'
  });
  // The report matches the disk: one file is gone, the rest was kept.
  expect((await readdir(join(h.root, 'dir'))).sort()).toHaveLength(1);
  expect(existsSync(join(h.root, 'dir'))).toBe(true);
});

it('a file replaced on disk whose revision could not be recorded reports an unconfirmed effect', async () => {
  const h = await localStore();
  await h.put('a.txt', 'one');
  const { file } = await h.files.read(h.actor, h.projectId, 'a.txt');
  h.state.failing = true;
  const failure = await h.files
    .write(h.actor, h.projectId, { path: 'a.txt', content: 'two', expectedVersion: file.version })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect(await readFile(join(h.root, 'a.txt'), 'utf8')).toBe('two');
});

it('a stale version check before a single file is staged stays a precondition refusal', async () => {
  const h = await localStore();
  await h.put('a.txt', 'one');
  const { file } = await h.files.read(h.actor, h.projectId, 'a.txt');
  const refusal = await h.files
    .write(h.actor, h.projectId, {
      path: 'a.txt',
      content: 'two',
      expectedVersion: file.version + 1
    })
    .catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(ProjectFilePreconditionError);
  expect(refusal).not.toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect(await readFile(join(h.root, 'a.txt'), 'utf8')).toBe('one');
});

it.each([
  {
    label: 'an unconfirmed effect is declared unknown to the ledger',
    fail: () => new ProjectEffectUnconfirmedError('project_file_version_conflict', 'unconfirmed'),
    code: 'EXTERNAL_UNKNOWN'
  },
  {
    label: 'a refusal before any change is a known failure',
    fail: () => new ProjectError('project_file_version_conflict', 'file changed, read again'),
    code: undefined
  },
  {
    label: 'a failed precondition is a known refusal',
    fail: () => new ProjectFilePreconditionError(),
    code: 'DISPATCH_REFUSED'
  }
])('the project file tool boundary maps $label', async ({ fail, code }) => {
  const access = createProjectFileToolsAccess({
    files: {
      write: async () => {
        throw fail();
      }
    } as never,
    target: async () => ({ projectId: 'project', lifecycle: 'active' }) as never
  });
  const error = await access
    .write({
      actor: { tenantId: 'tenant', userId: 'owner' } as never,
      sessionId: 'session',
      path: 'a.txt',
      content: 'two',
      expectedVersion: 1
    } as never)
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as { code?: string }).code).toBe(code);
  expect((error as Error).message).toMatch(/^project_file_version_conflict: /);
});

it('never leaves a begun local write without a receipt: a reported failure is kept as an unknown effect', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-write-ledger-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'authority.db'));
  cleanups.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  await db.transaction([
    {
      sql: `CREATE TABLE runtime_sessions (
        id TEXT PRIMARY KEY, header TEXT NOT NULL, inherited INTEGER NOT NULL CHECK(inherited>=0),
        event_count INTEGER NOT NULL DEFAULT 0 CHECK(event_count>=0),
        materialized INTEGER NOT NULL DEFAULT 0, writer TEXT,
        checkpoint_seq INTEGER, checkpoint_data BLOB, checkpoint_digest TEXT)`,
      script: false
    },
    {
      sql: `CREATE TABLE runtime_session_events (
        session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL CHECK(seq>=0), event TEXT NOT NULL,
        PRIMARY KEY(session_id,seq))`,
      script: false
    },
    {
      sql: 'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)',
      script: false
    },
    {
      sql: `CREATE TABLE local_folder_write_evidence (
        run_id TEXT NOT NULL, call_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        runtime_session_id TEXT NOT NULL, binding_digest TEXT NOT NULL,
        original_fence TEXT NOT NULL, active_fence TEXT NOT NULL, original_generation INTEGER NOT NULL,
        evidence TEXT NOT NULL, reviewed_inputs TEXT, file_result TEXT, PRIMARY KEY(run_id,call_id),
        FOREIGN KEY(run_id,call_id) REFERENCES agent_call_correlations(run_id,call_id) ON DELETE CASCADE)`,
      script: false
    }
  ]);
  const ledger = new LocalFolderRunLedger(db, store);
  const runId = newEntityId(),
    tenantId = newEntityId(),
    runtimeSessionId = newEntityId();
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId,
    workspaceId: newEntityId(),
    authority: 'local',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: 'isolated write',
    tools: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60000 },
    binding: null,
    principal: null,
    history: null,
    now: new Date()
  });
  expect(
    (
      await ledger.claimQueuedRun({
        tenantId,
        conversationId: newEntityId(),
        runId,
        runtimeSessionId,
        publicationId: newEntityId(),
        generationId: newEntityId(),
        createdAt: new Date().toISOString()
      })
    ).claimed
  ).toBe(true);
  const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
  const record = {
    runId,
    callId: 'tool:write',
    attemptId: 'tool:write',
    providerOrTool: 'workspace.files.write',
    kind: 'tool' as const,
    intent: {
      arguments: { path: 'a.txt' },
      schemaDigest: `sha256:${'b'.repeat(64)}`,
      sideEffect: 'external-unknown' as const,
      executionPin: { capability: 'workspace.files.write' }
    },
    writerFence: ownership.writerFence
  };
  expect((await ledger.beginDispatch({ ...record, ownership })).state).toBe('new');
  // The write began in an earlier attempt: its evidence record exists.
  await db.query(
    `INSERT INTO local_folder_write_evidence
    (run_id,call_id,attempt_id,runtime_session_id,binding_digest,original_fence,active_fence,original_generation,evidence)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      runId,
      record.callId,
      record.attemptId,
      runtimeSessionId,
      'binding',
      ownership.writerFence,
      ownership.writerFence,
      1,
      JSON.stringify({
        scope: 'fixture',
        prepared: false,
        mode: 0o600,
        parent: 'absent',
        directory: join(directory, 'absent'),
        before: null,
        stage: `.keeco-write-${'a'.repeat(32)}`,
        staged: {
          identity: 'absent',
          revision: '',
          modified: '0',
          links: 1,
          directory: false,
          file: true
        }
      })
    ]
  );
  await ledger.recordReceipt(record, {
    outcome: 'failed',
    toolResultVersion: 'native-tool-result-v1',
    result: { isError: true, error: { message: 'project_archived' }, content: [] },
    reason: 'project_archived'
  });
  expect((await ledger.loadCorrelations(runId, [record.callId]))[0]).toMatchObject({
    dispatchState: 'external-unknown',
    receipt: { outcome: 'external-unknown' }
  });
});
