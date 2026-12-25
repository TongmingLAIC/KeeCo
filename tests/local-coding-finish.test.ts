import { localSessionWorkspaceTargets } from '../apps/api/src/local-project-context.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { HarnessError } from '@keeco/harness/runtime/types';
import {
  openCodingDelivery,
  verifyLocalCodingFinish
} from '../apps/api/src/local-coding-finish.js';

it('lets read-only work finish without a runner and verifies workspace changes against the selected root', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-coding-finish-'));
  const db = await SqliteDatabase.open(join(directory, 'test.db'));
  try {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const root = newEntityId(),
      session = newEntityId(),
      run = newEntityId();
    const reviewTestedSource = vi.fn(async () => ({
      ok: true,
      issues: [] as { reason: 'missing-full' | 'failed' }[],
      verifiedExecutionIds: [] as string[]
    }));
    const verify = (withRunner = false) =>
      verifyLocalCodingFinish(
        db,
        withRunner ? { reviewTestedSource } : undefined,
        actor,
        root,
        session,
        run
      );
    await db.query(
      'CREATE TABLE agent_call_correlations(run_id,kind,provider_or_tool,intent,dispatch_state,receipt,call_id,receipt_recorded_at,intent_recorded_at)'
    );
    await expect(verify()).resolves.toBeUndefined();
    const record = (tool: string, path: string) =>
      db.query(
        "INSERT INTO agent_call_correlations VALUES(?,'tool',?,?,'completed',?,?,'2026-10-01','2026-10-01')",
        [
          run,
          tool,
          JSON.stringify({ arguments: { path } }),
          JSON.stringify({ outcome: 'succeeded', result: { value: { id: path } } }),
          'tool:' + path
        ]
      );
    await record('workspace.files.read', 'index.ts');
    await record('workspace.files.edit', 'README.md');
    await expect(verify()).resolves.toBeUndefined();
    await db.query('CREATE TABLE shell_executions(run_id,call_id,status,result)');
    await db.query("INSERT INTO shell_executions VALUES(?,'shell','running',NULL)", [run]);
    await expect(verify(true)).rejects.toThrow('running shell command');
    await db.query("UPDATE shell_executions SET status='completed',result=?", [
      JSON.stringify({ sourceChanged: false })
    ]);
    await expect(verify()).resolves.toBeUndefined();
    await db.query('UPDATE shell_executions SET result=?', [
      JSON.stringify({ sourceChanged: true })
    ]);
    await expect(verify()).rejects.toThrow('unavailable');
    await verify(true);
    expect(reviewTestedSource).toHaveBeenCalledWith(actor, root, session, run, true);
    await db.query('DELETE FROM shell_executions');
    await record('workspace.files.write', 'index.ts');
    await expect(verify()).rejects.toThrow('unavailable');
    reviewTestedSource.mockResolvedValue({ ok: false, issues: [], verifiedExecutionIds: [] });
    await expect(verify(true)).rejects.toThrow('No passing test receipt');
    const verifiedCases = vi.fn(async () => true);
    const offline = (goalVerificationCallIds?: string[]) =>
      verifyLocalCodingFinish(
        db,
        { reviewTestedSource },
        actor,
        root,
        session,
        run,
        { editPaths: [], ...(goalVerificationCallIds ? { goalVerificationCallIds } : {}) },
        undefined,
        verifiedCases
      );
    reviewTestedSource.mockResolvedValue({
      ok: false,
      issues: [{ reason: 'missing-full' }],
      verifiedExecutionIds: []
    });
    await expect(offline()).resolves.toBeUndefined();
    verifiedCases.mockResolvedValueOnce(false);
    await expect(offline()).rejects.toThrow('No passing test receipt');
    await expect(offline([])).rejects.toThrow('No passing test receipt');
    reviewTestedSource.mockResolvedValue({
      ok: false,
      issues: [{ reason: 'missing-full' }, { reason: 'failed' }],
      verifiedExecutionIds: []
    });
    await expect(offline()).rejects.toThrow('No passing test receipt');
    expect(verifiedCases).toHaveBeenCalledTimes(2);
    await record('project.process.run', 'old');
    await record('project.process.run', 'current');
    reviewTestedSource.mockResolvedValue({
      ok: true,
      issues: [],
      verifiedExecutionIds: ['current']
    });
    const finishGoal = (goalVerificationCallIds: string[]) =>
      verifyLocalCodingFinish(db, { reviewTestedSource }, actor, root, session, run, {
        editPaths: [],
        goalVerificationCallIds
      });
    await expect(finishGoal([])).rejects.toThrow('verification criterion');
    await expect(finishGoal(['tool:old'])).rejects.toThrow('verification criterion');
    await expect(finishGoal(['tool:current'])).resolves.toBeUndefined();
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('asks for a test only where this Run changed source and left it behind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-coding-source-'));
  const db = await SqliteDatabase.open(join(directory, 'test.db'));
  try {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const root = newEntityId(),
      session = newEntityId(),
      run = newEntityId();
    await db.query(
      'CREATE TABLE agent_call_correlations(run_id,kind,provider_or_tool,intent,dispatch_state,receipt,call_id,receipt_recorded_at,intent_recorded_at)'
    );
    await db.query('CREATE TABLE shell_executions(run_id,call_id,status,result)');
    let step = 0;
    const call = async (tool: string, args: object, value: object = {}) => {
      const id = `call${++step}`;
      await db.query(
        "INSERT INTO agent_call_correlations VALUES(?,'tool',?,?,'completed',?,?,?,?)",
        [
          run,
          tool,
          JSON.stringify({ arguments: args }),
          JSON.stringify({ outcome: 'succeeded', result: { value } }),
          'tool:' + id,
          `2026-10-01T00:00:${10 + step}Z`,
          `2026-10-01T00:00:${10 + step}Z`
        ]
      );
      return id;
    };
    const shell = async (added: string[], altered: string[]) =>
      db.query("INSERT INTO shell_executions VALUES(?,?,'completed',?)", [
        run,
        await call('shell.run', {}),
        JSON.stringify({ sourceChanged: true, sourceChanges: { added, altered } })
      ]);
    const present = new Set<string>();
    const reviewTestedSource = vi.fn(async () => ({
      ok: false,
      issues: [],
      verifiedExecutionIds: [] as string[]
    }));
    const verify = () =>
      verifyLocalCodingFinish(db, { reviewTestedSource }, actor, root, session, run, undefined, {
        currentFolderRevision: async () => 1,
        sourceInputs: async (_actor, _root, paths) =>
          paths.filter((path) => present.has(path)).map((path) => ({ path })) as never
      });

    for (const path of ['会议材料.docx', '要点.txt', '数据.csv', '附件.pdf'])
      await call('workspace.files.write', { path, expectedVersion: 0 });
    await shell(['输出/月报.xlsx'], ['会议材料.docx']);
    await expect(verify()).resolves.toBeUndefined();

    present.add('_extract.js').add('.build/dump.py');
    await call('workspace.files.write', { path: '_extract.js', expectedVersion: 0 });
    await shell(['.build/dump.py'], []);
    await expect(verify()).rejects.toThrow(
      'This Run created ["_extract.js",".build/dump.py"]. Remove any that only helped'
    );
    present.clear();
    await shell([], ['_extract.js']);
    await call(
      'workspace.files.remove_node',
      { path: '.build' },
      { kind: 'directory', files: ['.build/dump.py'] }
    );
    await call('project.process.run', {});
    reviewTestedSource.mockClear();
    await expect(verify()).resolves.toBeUndefined();
    expect(reviewTestedSource).not.toHaveBeenCalled();

    await call('git.branch_change', {});
    await expect(verify()).rejects.toThrow('No passing test receipt');
    expect(reviewTestedSource).toHaveBeenLastCalledWith(actor, root, session, run, false);

    await call(
      'workspace.files.remove_node',
      { path: 'lib' },
      { kind: 'directory', files: ['lib/old.js'] }
    );
    await expect(verify()).rejects.toThrow('No passing test receipt');
    expect(reviewTestedSource).toHaveBeenLastCalledWith(actor, root, session, run, true);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('raises unverified source changes at a plain ending only while the Run can still test them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-coding-delivery-'));
  const db = await SqliteDatabase.open(join(directory, 'test.db'));
  try {
    const id = newEntityId();
    await db.query(
      'CREATE TABLE agent_call_correlations(run_id,kind,provider_or_tool,intent,dispatch_state,receipt,call_id,receipt_recorded_at)'
    );
    const save = (path: string, callId: string, at: string) =>
      db.query(
        "INSERT INTO agent_call_correlations VALUES(?,'tool','workspace.files.write',?,'completed',?,?,?)",
        [
          id,
          JSON.stringify({ arguments: { path } }),
          JSON.stringify({ outcome: 'succeeded', result: { value: {} } }),
          callId,
          at
        ]
      );
    const verify = vi.fn(async () => {
      throw new HarnessError('No passing test receipt', 'DISPATCH_REFUSED');
    });
    const open = (capability: string) =>
      openCodingDelivery(
        db,
        { id, binding: { tools: [{ capability }] } } as unknown as Parameters<
          typeof openCodingDelivery
        >[1],
        verify
      );
    await save('notes.md', 'notes', '2026-10-01');
    expect(await open('project.process.run')).toEqual([]);
    await save('index.ts', 'first', '2026-10-02');
    expect(await open('workspace.files.write')).toEqual([]);
    expect(verify).not.toHaveBeenCalled();
    expect(await open('project.process.run')).toMatchObject([
      { subject: 'code', revision: 'first', text: expect.stringContaining('No passing test') }
    ]);
    await save('index.ts', 'second', '2026-10-03');
    expect(await open('project.process.run')).toMatchObject([{ revision: 'second' }]);
    verify.mockResolvedValueOnce(undefined as never);
    expect(await open('project.process.run')).toEqual([]);
    verify.mockRejectedValueOnce(new Error('database is closed'));
    await expect(open('project.process.run')).rejects.toThrow('database is closed');
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('checks planned saves against current versions and never probes a path from a different folder revision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-saves-'));
  const db = await SqliteDatabase.open(join(directory, 'test.db'));
  try {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const root = newEntityId(),
      session = newEntityId(),
      run = newEntityId();
    const file = { path: 'README.md', version: 2, digest: 'saved' };
    const scope = JSON.stringify([
      actor.tenantId,
      actor.userId,
      session,
      root,
      file.path,
      1,
      file.digest
    ]);
    await db.query(
      'CREATE TABLE local_folder_write_evidence(run_id,call_id,attempt_id,evidence,file_result)'
    );
    await db.query("INSERT INTO local_folder_write_evidence VALUES(?,'tool:save','a',?,?)", [
      run,
      JSON.stringify({ scope, folderRevision: 1 }),
      JSON.stringify(file)
    ]);
    await db.query(
      'CREATE TABLE agent_call_correlations(run_id,call_id,attempt_id,kind,provider_or_tool,intent,dispatch_state,receipt,receipt_recorded_at,intent_recorded_at)'
    );
    await db.query(
      "INSERT INTO agent_call_correlations VALUES(?,'tool:save','a','tool','workspace.files.write',?,'completed',?,NULL,'2026-10-01')",
      [
        run,
        JSON.stringify({ arguments: { path: file.path } }),
        JSON.stringify({ outcome: 'succeeded', result: { value: { file } } })
      ]
    );
    const sourceInputs = vi.fn(async () => [
      { ...file, version: 3, bytes: Buffer.alloc(0), mode: 0o644 }
    ]);
    const finish = (rev: number) =>
      verifyLocalCodingFinish(
        db,
        undefined,
        actor,
        root,
        session,
        run,
        { editPaths: [file.path] },
        { currentFolderRevision: async () => rev, sourceInputs }
      );
    await expect(finish(2)).rejects.toThrow('No confirmed save');
    expect(sourceInputs).not.toHaveBeenCalled();
    await expect(finish(1)).rejects.toThrow('changed after saving');
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('uses the same native root for file operations and completion in a project session', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const session = newEntityId(),
    project = newEntityId(),
    standalone = newEntityId();
  const sessionFolder = vi.fn(async (): Promise<{ id: string; path: string } | null> => null);
  const has = vi.fn(async () => true);
  const target = vi.fn(async () => ({ projectId: project, lifecycle: 'active' as const }));
  const roots = localSessionWorkspaceTargets({ sessionFolder, has }, { target });
  expect((await roots.workspaceTarget(actor, session)).projectId).toBe(project);
  expect(await roots.codingRoot(actor, session)).toBe(project);
  has.mockResolvedValueOnce(false);
  expect(await roots.codingRoot(actor, session)).toBeNull();
  sessionFolder.mockResolvedValue({ id: standalone, path: '/chosen' });
  expect(await roots.codingRoot(actor, session)).toBe(standalone);
  sessionFolder.mockResolvedValue(null);
  target.mockRejectedValueOnce(new Error('project_session_required'));
  expect(await roots.codingRoot(actor, session)).toBeNull();
});
