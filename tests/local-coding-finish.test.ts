import { localSessionWorkspaceTargets } from '../apps/api/src/local-project-context.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { verifyLocalCodingFinish } from '../apps/api/src/local-coding-finish.js';

it('lets read-only work finish without a runner and verifies workspace changes against the selected root', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-coding-finish-'));
  const db = await SqliteDatabase.open(join(directory, 'test.db'));
  try {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const root = newEntityId(),
      session = newEntityId(),
      run = newEntityId();
    const verifyTestedSource = vi.fn(async () => true);
    const verify = (withRunner = false) =>
      verifyLocalCodingFinish(
        db,
        withRunner ? { verifyTestedSource } : undefined,
        actor,
        root,
        session,
        run
      );
    await db.query(
      'CREATE TABLE agent_call_correlations(run_id,kind,provider_or_tool,intent,dispatch_state,receipt)'
    );
    await expect(verify()).resolves.toBeUndefined();
    const record = (tool: string, path: string) =>
      db.query("INSERT INTO agent_call_correlations VALUES(?,'tool',?,?,'completed',?)", [
        run,
        tool,
        JSON.stringify({ arguments: { path } }),
        JSON.stringify({ outcome: 'succeeded' })
      ]);
    await record('workspace.files.read', 'index.ts');
    await record('workspace.files.edit', 'README.md');
    await expect(verify()).resolves.toBeUndefined();
    await db.query('CREATE TABLE shell_executions(run_id,status,result)');
    await db.query("INSERT INTO shell_executions VALUES(?,'running',NULL)", [run]);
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
    expect(verifyTestedSource).toHaveBeenCalledWith(actor, root, session, run, true);
    await db.query('DELETE FROM shell_executions');
    await record('workspace.files.write', 'index.ts');
    await expect(verify()).rejects.toThrow('unavailable');
    verifyTestedSource.mockResolvedValue(false);
    await expect(verify(true)).rejects.toThrow('No passing test receipt');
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
