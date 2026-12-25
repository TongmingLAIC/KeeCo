import { executionValueDigest, type SqliteRunStore } from '@keeco/agent-runtime';
import {
  currentCapabilityId,
  type NativeToolDispatchReference,
  type ProjectFileView
} from '@keeco/contracts';
import { HarnessError } from '@keeco/harness/runtime/types';
import type { FileEditArguments } from '@keeco/plugins/composition/libraries/workspace/files';
import type { SqliteDatabase } from '@keeco/storage';

function refuse(gap?: { version: number; offset: number }): never {
  throw new HarnessError(
    '本次请求缺少当前版本的完整原文，未覆盖文件。局部修改请用 workspace.files.edit。' +
      (gap
        ? `确需整写时用 workspace.files.read 补读，expectedVersion=${gap.version}，offset=${gap.offset}。`
        : '若目录指令过大或历史已压缩，仅有预览和回执回读无法整写，请按唯一原文编辑。'),
    'DISPATCH_REFUSED'
  );
}

export async function assertLocalOverwrite(
  db: SqliteDatabase,
  runs: SqliteRunStore,
  input: {
    native: NativeToolDispatchReference;
    projectId: string;
    file: ProjectFileView;
    folderRevision: number;
    text: string;
    args: { path: string; content: string; expectedVersion: number } | FileEditArguments;
  }
) {
  const { native, projectId, file, text } = input;
  const edit = 'oldString' in input.args ? input.args : undefined;
  const missing = (offset?: number): never => {
    if (!edit) return refuse(offset === undefined ? undefined : { version: file.version, offset });
    throw new HarnessError(
      (edit.replaceAll
        ? '未覆盖全部实际匹配位置，未执行全局替换。'
        : '本次请求中没有目标位置的完整原文，未执行替换。') +
        `请用 workspace.files.read 按 expectedVersion=${file.version}` +
        (offset === undefined
          ? ' 读取目标附近的源码。'
          : `、offset=${offset} 补读，或改用唯一的局部原文。`),
      'DISPATCH_REFUSED'
    );
  };
  // Model intents contain cumulative history. Inspect only the intent owning this write.
  const { rows } = await db.query(
    `WITH owner AS MATERIALIZED (
       SELECT c.run_id, c.call_id, t.value AS action,
              json_extract(c.receipt, '$.result.visibleFileReads') AS pages
       FROM agent_call_correlations c
       JOIN json_each(c.receipt, '$.result.toolCalls') t ON json_extract(t.value, '$.id') = ?
       WHERE c.run_id = ? AND c.kind = 'model' AND c.dispatch_state = 'completed'
         AND c.receipt_outcome = 'succeeded'
       LIMIT 2
     )
     SELECT f.id AS file_id, owner.action, owner.pages
     FROM owner JOIN agent_call_correlations m ON m.run_id = owner.run_id AND m.call_id = owner.call_id
     JOIN agent_call_correlations w ON w.run_id = owner.run_id AND w.call_id = ?
       AND w.provider_or_tool = json_extract(owner.action, '$.name') AND w.kind = 'tool'
     JOIN local_code_files f ON f.project_id = ? AND f.path = ? AND f.version = ?
       AND f.digest = ? AND f.lifecycle = 'alive'
     WHERE json_extract(m.intent, '$.version') = 'native-model-input-v1'
       AND json_extract(m.intent, '$.entry.phase') = 'entered'
       AND json_extract(m.intent, '$.request.sessionId') = ?
       AND m.call_id = 'dsh:' || ? || ':boundary:' || json_extract(m.intent, '$.request.boundary.seq')`,
    [
      native.callId.slice(5),
      native.runId,
      native.callId,
      projectId,
      file.path,
      file.version,
      file.digest,
      native.runtimeSessionId,
      native.runtimeSessionId
    ]
  );
  const row = rows[0];
  if (rows.length !== 1 || !row?.pages) return missing();
  const action = JSON.parse(String(row.action));
  const pages = JSON.parse(String(row.pages));
  if (
    currentCapabilityId(action.name) !==
      (edit ? 'workspace.files.edit' : 'workspace.files.write') ||
    executionValueDigest(JSON.parse(action.arguments)) !== executionValueDigest(input.args) ||
    !Array.isArray(pages) ||
    !pages.length ||
    !pages.every(
      (p) =>
        typeof p?.callId === 'string' &&
        p.callId.startsWith('tool:') &&
        typeof p.digest === 'string'
    )
  )
    return missing();

  // The request may repeat reads of earlier turns. Only this Run and those in its sealed context
  // can own one.
  const digests = new Map(pages.map((page) => [page.callId as string, page.digest as string]));
  const owners = await db.query(
    `SELECT run_id, json_group_array(call_id) AS call_ids FROM agent_call_correlations
     WHERE call_id IN (SELECT value FROM json_each(?)) AND kind = 'tool'
       AND dispatch_state = 'completed' AND receipt_outcome = 'succeeded'
       AND (run_id = ? OR run_id IN (
         SELECT json_extract(s.value, '$.runId') FROM agent_runs r
         JOIN json_each(r.input, '$.sessionContext.sections') s WHERE r.id = ?))
     GROUP BY run_id`,
    [JSON.stringify([...digests.keys()]), native.runId, native.runId]
  );
  const ranges: { start: number; end: number }[] = [];
  const evidence = await Promise.all(
    owners.rows.map((owner) =>
      runs.readNativeToolEvidenceBatch(String(owner.run_id), JSON.parse(String(owner.call_ids)))
    )
  );
  for (const read of evidence.flatMap((batch) => batch ?? [])) {
    if (
      currentCapabilityId(read.tool) !== 'workspace.files.read' ||
      !read.arguments ||
      JSON.parse(read.arguments.content)?.path !== file.path
    )
      continue;
    const page = JSON.parse(read.result.content);
    if (
      page?.formatClass !== 'text' ||
      page.fileId !== row.file_id ||
      page.projectId !== projectId ||
      page.folderRevision !== input.folderRevision ||
      page.file?.path !== file.path ||
      page.file.version !== file.version ||
      page.file.digest !== file.digest ||
      page.totalCharacters !== text.length ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0 ||
      typeof page.text !== 'string' ||
      executionValueDigest(page) !== digests.get(read.callId)
    )
      continue;
    const end = page.offset + page.text.length;
    if (end <= text.length && text.slice(page.offset, end) === page.text)
      ranges.push({ start: page.offset, end });
  }
  if (!ranges.length) return missing();
  ranges.sort((a, b) => a.start - b.start);
  let index = 0;
  let covered = 0;
  function requireRange(start: number, end: number) {
    covered = Math.max(covered, start);
    while (index < ranges.length && ranges[index]!.start <= covered)
      covered = Math.max(covered, ranges[index++]!.end);
    if (covered < end) missing(covered);
  }
  if (!edit) return requireRange(0, text.length);
  const { oldString, replaceAll } = edit;
  let at = text.indexOf(oldString);
  if (!oldString || at < 0) return missing();
  do {
    requireRange(at, at + oldString.length);
    if (!replaceAll) return;
    at = text.indexOf(oldString, at + oldString.length);
  } while (at >= 0);
}
