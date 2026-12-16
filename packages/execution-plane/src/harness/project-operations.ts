import type { AgentReferenceRequest } from '@keeco/agent-context';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { Message } from '@keeco/harness/runtime/types';
import { nativeResultText } from './tool-content.js';

type Visible = NonNullable<AgentReferenceRequest['visibleProjectOperations']>;
const digest = (...facts: unknown[]) => sha256Hex(JSON.stringify(facts));

/** Only complete tool results can cover an operation. Arguments are proposals. */
export function visibleProjectOperations(runId: string, messages: readonly Message[]) {
  const edits: string[] = [];
  const commands: string[] = [];
  const calls = new Map<string, string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content)
        if (block.type === 'tool-call') calls.set(block.id, block.name);
      continue;
    }
    if (message.role !== 'tool' || message.isError || message.source.callId !== message.toolCallId)
      continue;
    const name = calls.get(message.toolCallId);
    const write = name === 'workspace.files.write' || name === 'project.files.write';
    if (!write && name !== 'project.process.run') continue;
    try {
      const value = JSON.parse(nativeResultText(message) ?? '') as {
        file?: { path?: string; version?: number };
        id?: string;
        status?: string;
        result?: { exitCode?: number };
      };
      if (write) {
        if (typeof value.file?.path === 'string' && Number.isSafeInteger(value.file.version))
          edits.push(digest(runId, `tool:${message.toolCallId}`, value.file.path, 'committed'));
      } else if (
        typeof value.id === 'string' &&
        value.status === 'completed' &&
        Number.isSafeInteger(value.result?.exitCode)
      )
        commands.push(digest(runId, value.id, value.status, value.result?.exitCode));
    } catch {
      // Unknown or paged results leave the authorized checkpoint intact.
    }
  }
  if (edits.length || commands.length)
    return { edits: edits.slice(-32), commands: commands.slice(-32) };
}

export interface ProjectCheckpoint {
  edits: { runId: string; callId: string; path: string; status: string }[];
  commands: { runId: string; executionId: string; status: string; exitCode: unknown }[];
}

export function uncoveredOperations(
  runId: string,
  checkpoint: ProjectCheckpoint,
  visible: Visible
) {
  return {
    ...checkpoint,
    edits: checkpoint.edits
      .filter(
        ({ runId: owner, callId, path, status }) =>
          owner !== runId ||
          status !== 'committed' ||
          !visible.edits.includes(digest(runId, callId, path, status))
      )
      .slice(0, 6),
    commands: checkpoint.commands
      .filter(
        ({ runId: owner, executionId, status, exitCode }) =>
          owner !== runId ||
          status !== 'completed' ||
          !visible.commands.includes(digest(runId, executionId, status, exitCode))
      )
      .slice(0, 4)
  };
}
