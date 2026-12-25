import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { HarnessError } from '@keeco/harness/runtime/types';
import type { Context } from '@keeco/cordis';
import type { RunRecord } from '@keeco/agent-runtime';
import type { OpenDelivery } from '@keeco/execution-plane';
import { formatForDocumentName } from '@keeco/document/task-policy';
import type { SessionFinishChecks } from '@keeco/plugins/composition/libraries/evidence/ports';
import type { SqliteDatabase } from '@keeco/storage';

type FileChecks = Pick<Context['workspaceFiles'], 'currentFolderRevision' | 'sourceInputs'>;

/** A test suite cannot attest to a document or a table of data. */
export function testable(path: string) {
  return !/\.(?:rst|csv|tsv)$/i.test(path) && ['code', null].includes(formatForDocumentName(path));
}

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

/** Each change of a Run in its folder, in order, by the paths it added and those already there. */
export async function localFileChanges(db: SqliteDatabase, runId: string) {
  const operations = await db.query(
    `SELECT provider_or_tool AS tool, call_id, receipt_recorded_at, intent_recorded_at AS at,
                CASE WHEN provider_or_tool='project.process.run'
                THEN json_extract(receipt,'$.result.value.id') END AS execution_id,
                json_extract(intent,'$.arguments.path') AS path,
                json_extract(intent,'$.arguments.destination') AS destination,
                json_extract(intent,'$.arguments.expectedVersion') AS expected,
                json_extract(receipt,'$.result.value.kind') AS kind,
                json_extract(receipt,'$.result.value.files') AS files
          FROM agent_call_correlations WHERE run_id=? AND kind='tool'
          AND provider_or_tool IN ('workspace.files.write','workspace.files.edit','workspace.files.remove',
            'workspace.files.move','workspace.files.copy','workspace.files.remove_node','project.files.write','project.files.edit','project.files.remove',
            'project.files.move','project.files.copy','project.files.remove_node','project.process.run',
            'git.branch_change','git.operation')
          AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'`,
    [runId]
  );
  const shellTable = await db.query(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='shell_executions'"
  );
  const shells = shellTable.rows.length
    ? (
        await db.query(
          `SELECT status, json_extract(result,'$.sourceChanged') AS changed,
                  json_extract(result,'$.sourceChanges') AS changes,
                  (SELECT min(intent_recorded_at) FROM agent_call_correlations c
                    WHERE c.run_id=s.run_id AND c.kind='tool' AND c.call_id='tool:'||s.call_id) AS at
             FROM shell_executions s WHERE run_id=?`,
          [runId]
        )
      ).rows
    : [];
  const touches: { at: string; added: string[]; altered: string[] }[] = [];
  let unattributed = false;
  let moved = false;
  for (const { tool, at, path, destination, expected, kind, files: held } of operations.rows) {
    if (tool === 'project.process.run') continue;
    if (/^git\./.test(String(tool))) {
      moved = true;
      continue;
    }
    // A removed directory changes the files it held, which only its receipt names.
    if (kind === 'directory' && /\.remove_node$/.test(String(tool))) {
      if (typeof held !== 'string') unattributed = true;
      else touches.push({ at: String(at), added: [], altered: JSON.parse(held) as string[] });
      continue;
    }
    const names = [path, ...(destination ? [destination] : [])].filter(
      (name) => typeof name === 'string'
    );
    if (names.length < (destination ? 2 : 1)) unattributed = true;
    // The store saves at expectedVersion 0 only where no file exists.
    else if (/\.files\.write$/.test(String(tool)) && expected === 0)
      touches.push({ at: String(at), added: names, altered: [] });
    else touches.push({ at: String(at), added: [], altered: names });
  }
  for (const { changed, changes, at } of shells) {
    if (changed === 0) continue;
    if (typeof changes !== 'string' || typeof at !== 'string') unattributed = true;
    else touches.push({ at, ...(JSON.parse(changes) as { added: string[]; altered: string[] }) });
  }
  touches.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return {
    operations: operations.rows,
    touches,
    unattributed,
    moved,
    running: shells.some(({ status }) => status === 'running')
  };
}

export async function verifyLocalCodingFinish(
  db: SqliteDatabase,
  execution: Pick<Context['workspaceExecution'], 'reviewTestedSource'> | undefined,
  actor: { tenantId: string; userId: string },
  rootId: string,
  sessionId: string,
  runId: string,
  checks: SessionFinishChecks = { editPaths: [] },
  files?: FileChecks,
  verifiedCases?: () => Promise<boolean>
) {
  const { operations, touches, unattributed, moved, running } = await localFileChanges(db, runId);
  if (running)
    throw new HarnessError(
      'Wait for the running shell command before reporting completion.',
      'DISPATCH_REFUSED'
    );
  const created = new Map<string, boolean>();
  for (const { added, altered } of touches) {
    for (const path of altered) if (testable(path) && !created.has(path)) created.set(path, false);
    for (const path of added) if (testable(path) && !created.has(path)) created.set(path, true);
  }

  if (checks.editPaths.length)
    await verifyPlannedSaves(db, files, actor, rootId, sessionId, runId, checks.editPaths);
  const own = [...created].filter(([, value]) => value).map(([path]) => path);
  // A file this Run created and removed again leaves nothing for a test to cover.
  const kept = !own.length
    ? []
    : files
      ? await files.sourceInputs(actor, rootId, own).then(
          (found) => found.map((file) => file.path),
          () => own
        )
      : own;
  const requiresTest = unattributed || kept.length > 0 || created.size > own.length;
  // A Run that left no source change has nothing for a test to attest. Only a Git move of the
  // working files can still outdate a check it ran.
  if (!requiresTest && !(moved && operations.some(({ tool }) => tool === 'project.process.run')))
    return;
  if (!execution) {
    throw new HarnessError(
      'The snapshot execution provider is unavailable. The current source could not be verified.',
      'DISPATCH_REFUSED'
    );
  }
  const review = await execution.reviewTestedSource(actor, rootId, sessionId, runId, requiresTest);
  // A complete offline suite can supply a missing full test, never excuse an outstanding check.
  if (
    !review.ok &&
    requiresTest &&
    !checks.goalVerificationCallIds &&
    review.issues.length === 1 &&
    review.issues[0]?.reason === 'missing-full' &&
    (await verifiedCases?.())
  )
    return;
  if (!review.ok)
    throw new HarnessError(
      `No passing test receipt for required checks on the current files (${review.issues.length} outstanding). ${JSON.stringify(review.issues.slice(0, 4))}. Inspect executionId with project.process.review. Resolve unknown outcomes and missing inputs first. Rerun failed or stale checks with the same command, cwd and sourcePaths after corrections. For missing-full, run a relevant test without sourcePaths.${kept.length ? ` This Run created ${JSON.stringify(kept.slice(0, 4))}. Remove any that only helped with this task: a removed helper needs no test.` : ''}`,
      'DISPATCH_REFUSED'
    );
  if (!requiresTest || !checks.goalVerificationCallIds) return;
  const cited = new Set(checks.goalVerificationCallIds);
  if (
    !operations.some(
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
  const saves = operations.filter((row) => /\.files\.(edit|write)$/.test(String(row.tool)));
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

/** Applies the same check to a plain reply, once this Run saved source code or ran a suite
 * and has the tool that can act on the answer. */
export async function openCodingDelivery(
  db: SqliteDatabase,
  run: Pick<RunRecord, 'id' | 'binding'>,
  verify: () => Promise<void>
): Promise<OpenDelivery[]> {
  if (
    !run.binding?.tools.some(
      ({ capability }) =>
        capability === 'project.process.run' ||
        capability === resourceOperation('verifyProjectCases')
    )
  )
    return [];
  const { rows } = await db.query(
    `SELECT provider_or_tool AS tool, call_id, json_extract(intent,'$.arguments.path') AS path
       FROM agent_call_correlations WHERE run_id=? AND kind='tool'
       AND provider_or_tool IN ('workspace.files.write','workspace.files.edit','project.files.write',
         'project.files.edit','project.process.run')
       AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'
       ORDER BY receipt_recorded_at DESC, call_id DESC`,
    [run.id]
  );
  const latest = rows.find(
    ({ tool, path }) =>
      tool === 'project.process.run' || formatForDocumentName(String(path)) === 'code'
  );
  if (!latest) return [];
  try {
    await verify();
    return [];
  } catch (error) {
    if (!(error instanceof HarnessError)) throw error;
    return [
      { subject: 'code', revision: String(latest.call_id), text: `代码修改：${error.message}` }
    ];
  }
}
