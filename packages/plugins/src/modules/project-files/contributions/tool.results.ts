import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import { truncateText, utf8ByteLength } from '@keeco/contracts/utf8';
import { isResultRecord as record, type ToolResultProvider } from '../../../tool-results.js';

function completedCommand(value: unknown) {
  if (!record(value) || typeof value.id !== 'string' || value.status !== 'completed') return;
  const exitCode = record(value.result) ? value.result.exitCode : undefined;
  if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode))
    return { id: value.id, status: value.status, exitCode } as const;
}

const provider: ToolResultProvider = (tool) => {
  if (tool !== 'project.process.run' && tool !== 'project.process.review') return;
  return {
    ...(tool === 'project.process.run' ? { completedCommand } : {}),
    preview({ value, read, totalCharacters, bytes }) {
      if (!record(value)) return;
      const command = localCommandPreview(value, read, totalCharacters);
      if (command && utf8ByteLength(command) < bytes) return command;
    }
  };
};

// Keep the execution status and diagnostics together even if a failing command
// filled the output budget. The original bounded streams remain in the ledger.
function localCommandPreview(
  receipt: Record<string, unknown>,
  read: Record<string, string>,
  totalCharacters: number
) {
  const page = receipt.executions;
  const history = { version: 'tool-result-preview-v1', totalCharacters, read };
  if (Array.isArray(page) && page.length > 1) {
    if (!page.some((row) => record(row) && row.sourceSnapshotVersion === 'code-tree-v2'))
      return null;
    const executions = [];
    for (const row of page) {
      if (!record(row) || typeof row.id !== 'string') return null;
      const result = record(row.result) ? row.result : null;
      executions.push({
        id: row.id,
        sessionId: row.sessionId,
        status: row.status,
        failureStage: row.failureStage,
        sourceCurrent: row.sourceCurrent,
        scoped: Array.isArray(row.sourcePaths),
        result: result && {
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          canceled: result.canceled,
          outputTruncated: [result.stdout, result.stderr].some((s) => record(s) && s.truncated)
        }
      });
    }
    const index = JSON.stringify({
      executions,
      nextCursor: receipt.nextCursor,
      historicalEvidence: {
        ...history,
        note: 'Execution index only. Use project.process.review with executionId for the command, scope, diagnostics and output.'
      }
    });
    return utf8ByteLength(index) <= SESSION_TOOL_RESULT_BYTES ? index : null;
  }
  const value = Array.isArray(page) ? page[0] : receipt;
  if (!record(value)) return null;
  if (value.sourceSnapshotVersion !== 'code-tree-v2' || !record(value.result)) return null;
  const result = { ...value.result };
  const omitted: string[] = [];
  for (const key of ['stdout', 'stderr']) {
    const output = result[key];
    if (!record(output) || typeof output.text !== 'string') return null;
    const text = output.text;
    if (utf8ByteLength(text) < 768) continue;
    const stream = { ...output };
    delete stream.text;
    if (!record(value.diagnostics) || !value.diagnostics.excerpts) {
      stream.head = truncateText(text, 160);
      stream.tail = text.slice(-240).replace(/^[\uDC00-\uDFFF]/, '');
    }
    result[key] = stream;
    omitted.push('result.' + key + '.text');
  }
  const view: Record<string, unknown> = { ...value, result };
  for (const key of ['excluded', 'sourcePaths', 'command']) {
    if (!Array.isArray(view[key]) || utf8ByteLength(JSON.stringify(view[key])) <= 1024) continue;
    omitted.push(key);
    view[key + 'Count'] = view[key].length;
    delete view[key];
  }
  if (!omitted.length) return null;
  const content = JSON.stringify({
    ...(Array.isArray(page) ? { ...receipt, executions: [view] } : view),
    historicalEvidence: {
      ...history,
      omitted: Array.isArray(page) ? omitted.map((path) => 'executions[0].' + path) : omitted,
      note: 'Partial command receipt. Read omitted fields from this result. Stream truncation still applies.'
    }
  });
  return utf8ByteLength(content) <= SESSION_TOOL_RESULT_BYTES ? content : null;
}

export default { order: 0, value: { module: 'project-files', provider } };
