import { HarnessError } from '@keeco/harness/runtime/types';
import type { Context } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage';

export async function verifyLocalCodingFinish(
  db: SqliteDatabase,
  execution: Pick<Context['workspaceExecution'], 'verifyTestedSource'> | undefined,
  actor: { tenantId: string; userId: string },
  rootId: string,
  sessionId: string,
  runId: string
) {
  const operations = await db.query(
    `SELECT provider_or_tool AS tool, json_extract(intent,'$.arguments.path') AS path,
                json_extract(intent,'$.arguments.destination') AS destination
          FROM agent_call_correlations WHERE run_id=? AND kind='tool'
          AND provider_or_tool IN ('workspace.files.write','workspace.files.edit','workspace.files.remove',
            'workspace.files.move','workspace.files.copy','workspace.files.remove_node','project.files.write','project.files.edit','project.files.remove',
            'project.files.move','project.files.copy','project.files.remove_node','project.process.run')
          AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'`,
    [runId]
  );
  const shellTable = await db.query(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='shell_executions'"
  );
  const shells = shellTable.rows.length
    ? (
        await db.query(
          "SELECT status, json_extract(result,'$.sourceChanged') AS changed FROM shell_executions WHERE run_id=?",
          [runId]
        )
      ).rows
    : [];
  if (shells.some(({ status }) => status === 'running'))
    throw new HarnessError(
      'Wait for the running shell command before reporting completion.',
      'DISPATCH_REFUSED'
    );
  const requiresTest =
    shells.some(({ changed }) => changed !== 0) ||
    operations.rows.some(
      ({ tool, path, destination }) =>
        tool !== 'project.process.run' &&
        [path, ...(destination ? [destination] : [])].some(
          (name) => typeof name !== 'string' || !/\.(?:md|rst)$/i.test(name)
        )
    );

  if (!execution) {
    if (!requiresTest && !operations.rows.some(({ tool }) => tool === 'project.process.run'))
      return;
    throw new HarnessError(
      'The snapshot execution provider is unavailable. The current source could not be verified.',
      'DISPATCH_REFUSED'
    );
  }
  if (!(await execution.verifyTestedSource(actor, rootId, sessionId, runId, requiresTest)))
    throw new HarnessError(
      'No passing test receipt matches the current saved working folder. Run the relevant suite with project.process.run on the current files before reporting completion.',
      'DISPATCH_REFUSED'
    );
}
