import { HarnessError } from '@keeco/harness/runtime/types';
import type { Context } from '@keeco/cordis';
import type { SessionFinishChecks } from '@keeco/plugins/sessions';
import type { SqliteDatabase } from '@keeco/storage';

type FileChecks = Pick<Context['workspaceFiles'], 'currentFolderRevision' | 'sourceInputs'>;

async function verifyPlannedSaves(
  db: SqliteDatabase,
  files: FileChecks | undefined,
  actor: { tenantId: string; userId: string },
  rootId: string,
  sessionId: string,
  runId: string,
  paths: readonly string[]
) {
  if (!files) throw new HarnessError('Cannot confirm planned local saves.', 'DISPATCH_REFUSED');
  const revision = await files.currentFolderRevision(actor, rootId);
  const { rows } = await db.query(
    `SELECT json_extract(j.file_result,'$.path') AS path, json_extract(j.file_result,'$.digest') AS digest,
            json_extract(j.file_result,'$.version') AS version, json_extract(j.evidence,'$.scope') AS scope,
            json_extract(j.evidence,'$.folderRevision') AS revision
       FROM local_folder_write_evidence j JOIN agent_call_correlations c
         ON c.run_id=j.run_id AND c.call_id=j.call_id AND c.attempt_id=j.attempt_id
       WHERE j.run_id=? AND j.file_result IS NOT NULL AND c.kind='tool'
         AND c.provider_or_tool IN ('workspace.files.edit','workspace.files.write','project.files.edit','project.files.write')
         AND c.dispatch_state='completed' AND json_extract(c.receipt,'$.outcome')='succeeded'
         AND json_extract(j.file_result,'$.path') IN (SELECT value FROM json_each(?))
         AND json_extract(c.intent,'$.arguments.path')=json_extract(j.file_result,'$.path')
         AND json_extract(c.receipt,'$.result.value.file.path')=json_extract(j.file_result,'$.path')
         AND json_extract(c.receipt,'$.result.value.file.version')=json_extract(j.file_result,'$.version')
         AND json_extract(c.receipt,'$.result.value.file.digest')=json_extract(j.file_result,'$.digest')
       ORDER BY j.rowid`,
    [runId, JSON.stringify(paths)]
  );
  const saved = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const scope = JSON.parse(String(row.scope));
    if (
      scope[0] === actor.tenantId &&
      scope[1] === actor.userId &&
      scope[2] === sessionId &&
      scope[3] === rootId &&
      scope[4] === row.path &&
      scope[6] === row.digest &&
      (row.revision ?? scope[8]) === revision
    )
      saved.set(String(row.path), row);
  }
  const missing = paths.filter((path) => !saved.has(path));
  if (missing.length)
    throw new HarnessError(
      `No confirmed save for planned files ${JSON.stringify(missing.slice(0, 3))}. Inspect current files and complete the missing work. If the approach changed, revise agent.plan. Do not rewrite unchanged files just to produce receipts.`,
      'DISPATCH_REFUSED'
    );
  const current = await files.sourceInputs(actor, rootId, paths);
  const matched = new Set(
    current
      .filter(
        (file) =>
          file.digest === saved.get(file.path)?.digest &&
          file.version === saved.get(file.path)?.version
      )
      .map((file) => file.path)
  );
  const changed = paths.filter((path) => !matched.has(path));
  if (changed.length || revision !== (await files.currentFolderRevision(actor, rootId)))
    throw new HarnessError(
      `Planned files or folder changed after saving. Re-read and reconcile the current work before retrying. Preserve user changes. ${JSON.stringify(changed.slice(0, 3))}`,
      'DISPATCH_REFUSED'
    );
}

export async function verifyLocalCodingFinish(
  db: SqliteDatabase,
  execution: Pick<Context['workspaceExecution'], 'reviewTestedSource'> | undefined,
  actor: { tenantId: string; userId: string },
  rootId: string,
  sessionId: string,
  runId: string,
  checks: SessionFinishChecks = { editPaths: [] },
  files?: FileChecks
) {
  const operations = await db.query(
    `SELECT provider_or_tool AS tool, call_id, receipt_recorded_at, CASE WHEN provider_or_tool='project.process.run'
                THEN json_extract(receipt,'$.result.value.id') END AS execution_id,
                json_extract(intent,'$.arguments.path') AS path,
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

  if (checks.editPaths.length)
    await verifyPlannedSaves(db, files, actor, rootId, sessionId, runId, checks.editPaths);
  if (!execution) {
    if (!requiresTest && !operations.rows.some(({ tool }) => tool === 'project.process.run'))
      return;
    throw new HarnessError(
      'The snapshot execution provider is unavailable. The current source could not be verified.',
      'DISPATCH_REFUSED'
    );
  }
  const review = await execution.reviewTestedSource(actor, rootId, sessionId, runId, requiresTest);
  if (!review.ok)
    throw new HarnessError(
      `No passing test receipt for required checks on the current files (${review.issues.length} outstanding). ${JSON.stringify(review.issues.slice(0, 4))}. Inspect executionId with project.process.review. Resolve unknown outcomes and missing inputs first. Rerun failed or stale checks with the same command, cwd and sourcePaths after corrections. For missing-full, run a relevant test without sourcePaths.`,
      'DISPATCH_REFUSED'
    );
  if (!requiresTest || !checks.goalVerificationCallIds) return;
  const cited = new Set(checks.goalVerificationCallIds);
  if (
    !operations.rows.some(
      (row) =>
        row.tool === 'project.process.run' &&
        cited.has(String(row.call_id)) &&
        review.verifiedExecutionIds.includes(String(row.execution_id))
    )
  )
    throw new HarnessError(
      'The goal report needs a verification criterion citing a passing project.process.run on the current full snapshot. Find its original call ID with agent.result part=index.',
      'DISPATCH_REFUSED'
    );
  const saves = operations.rows.filter((row) => /\.files\.(edit|write)$/.test(String(row.tool)));
  if (!saves.length) return;
  // A Git index observation can accompany a verification but has no patch of its own.
  const git = await db.query(
    `SELECT provider_or_tool AS tool, intent_recorded_at, json_extract(intent,'$.arguments.path') AS path,
           json_extract(receipt,'$.result.value.truncated') AS truncated,
           json_extract(receipt,'$.result.value.exitCode') AS code,
           length(json_extract(receipt,'$.result.value.patch')) AS size
      FROM agent_call_correlations WHERE run_id=? AND kind='tool'
      AND call_id IN (SELECT value FROM json_each(?))
      AND (provider_or_tool='git.diff' OR (provider_or_tool='git.review' AND json_extract(intent,'$.arguments.view')='index'))
      AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'`,
    [runId, JSON.stringify(checks.goalVerificationCallIds)]
  );
  if (!git.rows.length) return;
  const diffs = git.rows.filter((row) => row.tool === 'git.diff');
  if (
    !diffs.length ||
    diffs.some(
      (diff) =>
        diff.truncated !== 0 ||
        diff.code !== 0 ||
        !diff.size ||
        saves.some(
          (save) =>
            (!diff.path || diff.path === save.path) &&
            String(save.receipt_recorded_at) > String(diff.intent_recorded_at)
        )
    )
  )
    throw new HarnessError(
      'Git verification needs a complete git.diff after the relevant saves. Use path to narrow a truncated patch. Cite index metadata, earlier or empty diffs as observations only. If no patch is available, verify changes from current files and state the limit.',
      'DISPATCH_REFUSED'
    );
}
