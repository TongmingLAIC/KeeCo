import type { AgentReferenceRequest } from '@keeco/agent-context';
import {
  executionValueDigest,
  nativeToolReceiptLocator,
  type DriverTranscriptEntry
} from '@keeco/agent-runtime';
import { currentCapabilityId } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
import type { Message } from '@keeco/harness/runtime/types';
import { workspaceEditor, workspaceReader, workspaceWriter } from '../session-tool-roles.js';
import { nativeResultText } from './tool-content.js';

type Visible = NonNullable<AgentReferenceRequest['visibleProjectOperations']>;
const digest = (...facts: unknown[]) => sha256Hex(JSON.stringify(facts));

/** The sealed model input precedes history projection. Only the final transcript can
 * attest to a page surviving projection, and only the ledger owns the original page. */
export function visibleFileReads(
  transcript: readonly DriverTranscriptEntry[],
  calls: readonly { name: string; arguments: string }[]
) {
  const targets = new Set<string>();
  for (const call of calls) {
    const capability = currentCapabilityId(call.name ?? '');
    if (capability !== workspaceWriter && capability !== workspaceEditor) continue;
    try {
      const args = JSON.parse(call.arguments);
      if (
        Number.isSafeInteger(args?.expectedVersion) &&
        args.expectedVersion > 0 &&
        typeof args.path === 'string'
      )
        targets.add(args.expectedVersion + ':' + args.path);
    } catch {
      // Malformed proposals are handled by tool validation.
    }
  }
  if (!targets.size) return;
  const reads = new Set<string>();
  const pages = [];
  for (const entry of transcript) {
    if (entry.role === 'assistant')
      for (const call of entry.toolCalls ?? [])
        if (workspaceReader && currentCapabilityId(call.name) === workspaceReader)
          reads.add(call.id);
    const id = entry.toolCallId;
    if (
      entry.role !== 'tool' ||
      !id ||
      !reads.has(id) ||
      entry.isError ||
      entry.contentParts?.length
    )
      continue;
    const locator = nativeToolReceiptLocator(id);
    try {
      const text = entry.content;
      const page = JSON.parse(text.endsWith(locator) ? text.slice(0, -locator.length) : text);
      if (
        page?.formatClass === 'text' &&
        typeof page.text === 'string' &&
        typeof page.fileId === 'string' &&
        Number.isSafeInteger(page.folderRevision) &&
        targets.has(page.file?.version + ':' + page.file?.path) &&
        !page.historicalEvidence
      )
        pages.push({ callId: 'tool:' + id, digest: executionValueDigest(page) });
    } catch {
      // Partial views and plain text do not prove a complete read receipt.
    }
  }
  return pages.length ? pages : undefined;
}

/** Only complete tool results can cover an operation. Arguments are proposals. */
export function visibleProjectOperations(runId: string, messages: readonly Message[]) {
  const edits = new Map<string, string>();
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
    const name = currentCapabilityId(calls.get(message.toolCallId) ?? '');
    const edit = name === workspaceEditor;
    const write = name === workspaceWriter;
    const completedCommand = toolResultPolicy(name)?.completedCommand;
    if (!write && !edit && !completedCommand) continue;
    try {
      const value = JSON.parse(nativeResultText(message) ?? '') as {
        file?: { path?: string; version?: number };
        replacements?: number;
        historicalEvidence?: unknown;
        truncated?: boolean;
      };
      if (value.historicalEvidence || value.truncated) continue;
      if (write || edit) {
        if (
          edit &&
          (!Number.isSafeInteger(value.replacements) ||
            !value.replacements ||
            value.replacements < 1)
        )
          continue;
        if (typeof value.file?.path === 'string' && Number.isSafeInteger(value.file.version)) {
          const { path, version } = value.file;
          edits.delete(path);
          edits.set(path, digest(runId, `tool:${message.toolCallId}`, path, version, 'committed'));
        }
      } else {
        const command = completedCommand?.(value);
        if (command) commands.push(digest(runId, command.id, command.status, command.exitCode));
      }
    } catch {
      // Unknown or paged results leave the authorized checkpoint intact.
    }
  }
  if (edits.size || commands.length)
    return { edits: [...edits.values()].slice(-32), commands: commands.slice(-32) };
}

export interface ProjectCheckpoint {
  edits: { runId: string; callId: string; path: string; version?: number; status: string }[];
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
        ({ runId: owner, callId, path, version, status }) =>
          owner !== runId ||
          status !== 'committed' ||
          !visible.edits.includes(digest(runId, callId, path, version, status))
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
