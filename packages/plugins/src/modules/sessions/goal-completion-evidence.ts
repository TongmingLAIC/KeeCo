import { historyContentDigest, type RunToolEvidence } from '@keeco/agent-runtime';
import { ATTACHMENT_TURN_BYTES } from '@keeco/agent-runtime/portable';
import {
  catalogDiscoveryTools,
  currentCapabilityId,
  SESSION_GOAL_CRITERION_CALL_LIMIT
} from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type {
  SessionGoalCompletionReport,
  SessionGoalCompletionEvidence,
  SessionToolRole
} from '@keeco/contracts';
import { sessionAttachmentReader } from './attachment-tool.js';

function attachmentTextSpans(reads: Record<string, unknown>[]) {
  return reads.flatMap(
    ({ offset, text, totalCharacters, sourceCoverage, format, verifiedPreviewEnd }) =>
      sourceCoverage === 'complete' &&
      typeof format === 'string' &&
      typeof text === 'string' &&
      typeof offset === 'number' &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      typeof totalCharacters === 'number' &&
      Number.isSafeInteger(totalCharacters) &&
      text.length > 0 &&
      offset + text.length <= totalCharacters
        ? [
            {
              offset: verifiedPreviewEnd === offset ? 0 : offset,
              end: offset + text.length,
              bytes: utf8ByteLength(text),
              totalCharacters,
              format
            }
          ]
        : []
  );
}

function coversAttachmentText(spans: ReturnType<typeof attachmentTextSpans>, grouped = false) {
  if (
    grouped &&
    (spans.length <= SESSION_GOAL_CRITERION_CALL_LIMIT ||
      spans.reduce((total, span) => total + span.bytes, 0) <= ATTACHMENT_TURN_BYTES)
  )
    return false;
  let end = 0;
  for (const span of spans.sort((a, b) => a.offset - b.offset)) {
    if (
      span.offset > end ||
      (grouped && span.offset !== end) ||
      span.format !== spans[0]!.format ||
      span.totalCharacters !== spans[0]!.totalCharacters
    )
      return false;
    end = Math.max(end, span.end);
  }
  return end === spans[0]?.totalCharacters;
}

/** Verify provenance, not whether the model's interpretation proves a requirement. */
export async function goalCompletionEvidence(
  report: SessionGoalCompletionReport,
  read: (callId: string) => Promise<RunToolEvidence | null>,
  currentSource?: (root: string, execution: string, digest: string) => Promise<boolean>,
  toolRole?: (tool: string) => SessionToolRole | undefined
): Promise<SessionGoalCompletionEvidence[]> {
  const result: SessionGoalCompletionEvidence[] = [];
  const attachmentReads = new Map<string, Record<string, unknown>>();
  const excluded = new Set([
    'agent.plan',
    'agent.finish',
    'tools.load',
    ...catalogDiscoveryTools,
    'agent.result',
    'session.evidence.read'
  ]);
  for (const callId of new Set(report.criteria.flatMap((criterion) => criterion.callIds))) {
    // An explicit historical observation cannot waive another criterion's
    // verification of the same call. Older reports retain success semantics.
    const observation = report.criteria
      .filter((criterion) => criterion.callIds.includes(callId))
      .every((criterion) => criterion.purpose === 'observation');
    const receipt = await read(callId);
    if (!receipt || excluded.has(receipt.tool))
      throw new Error('goal_completion_evidence_required');
    const failed = () =>
      new Error(
        `goal_completion_evidence_failed: ${receipt.callId} (${receipt.tool}). This receipt does not establish ${observation ? 'a finished, recorded command result' : 'successful verification'}. Use agent.result part=index to locate original receipts. A historical failure may support a criterion with purpose=observation, never a claim that a fix passed; keep a separate verification criterion with current passing results. Missing or unfinished results cannot be completed observations.`
      );
    // Tool transport success alone is not a successful command/test receipt.
    let value: unknown;
    try {
      value = JSON.parse(receipt.result.content);
    } catch {
      /* Plain text is retained as evidence. */
    }
    const shellCommand = ['shell.run', 'shell.wait'].includes(currentCapabilityId(receipt.tool));
    if (
      (receipt.tool === 'project.process.run' || shellCommand) &&
      (!value || typeof value !== 'object')
    )
      throw failed();
    if (value && typeof value === 'object') {
      const data = value as Record<string, unknown>;
      const role =
        toolRole?.(receipt.tool) ??
        (receipt.tool === sessionAttachmentReader.id
          ? sessionAttachmentReader.sessionRole
          : undefined);
      if (role === 'attachmentReader') attachmentReads.set(callId, data);
      // A successful metadata lookup may explain why no commit can be
      // reviewed. Keep that as an observation, not successful completion.
      if (
        !observation &&
        currentCapabilityId(receipt.tool) === 'git.review' &&
        typeof data.unavailableReason === 'string' &&
        data.unavailableReason.trim()
      )
        throw failed();
      if (
        shellCommand &&
        (!['completed', 'failed', 'timed_out', 'interrupted'].includes(String(data.status)) ||
          (!observation && data.status !== 'completed'))
      )
        throw failed();
      if (receipt.tool === 'project.process.run' || shellCommand) {
        // Desktop commands return a durable execution record; server commands
        // return the command result directly. Both need a finished result;
        // observation permits its actual failure/termination as a historical fact.
        const result = data.result === undefined ? data : data.result;
        const command =
          result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
        if (
          !command ||
          !(
            Number.isSafeInteger(command.exitCode) ||
            (command.exitCode === null &&
              (command.timedOut === true ||
                command.canceled === true ||
                command.cancelled === true ||
                (typeof command.signal === 'string' && command.signal.length > 0)))
          ) ||
          (data.result !== undefined && data.status !== 'completed')
        )
          throw failed();
        if (
          !observation &&
          (command.exitCode !== 0 ||
            command.timedOut === true ||
            command.canceled === true ||
            command.cancelled === true ||
            command.signal != null ||
            data.sourceCurrent === false ||
            data.sourceCurrent === null)
        )
          throw failed();
        if (
          !observation &&
          currentSource &&
          receipt.tool === 'project.process.run' &&
          data.sourceSnapshotVersion === 'code-tree-v2'
        ) {
          if (
            typeof data.projectId !== 'string' ||
            typeof data.id !== 'string' ||
            typeof data.sourceDigest !== 'string' ||
            data.sourceDigest !== command.verifiedSourceDigest ||
            !(await currentSource(data.projectId, data.id, data.sourceDigest))
          )
            throw failed();
        }
        const workspace = command.workspace;
        if (!observation && workspace && typeof workspace === 'object') {
          const sync = workspace as Record<string, unknown>;
          if (
            sync.scanTruncated === true ||
            ['conflicts', 'rejected', 'skippedOversized', 'skippedInvalid'].some(
              (key) => Array.isArray(sync[key]) && sync[key].length > 0
            )
          )
            throw failed();
        }
      }
      if (
        !observation &&
        (data.ok === false ||
          data.success === false ||
          data.timedOut === true ||
          data.canceled === true ||
          data.cancelled === true ||
          (data.exitCode !== undefined && data.exitCode !== 0) ||
          ['failed', 'canceled', 'cancelled', 'error', 'interrupted'].includes(String(data.status)))
      )
        throw failed();
    }
    result.push({
      callId: receipt.callId,
      tool: receipt.tool,
      resultDigest: historyContentDigest(receipt.result.content),
      ...(observation ? { purpose: 'observation' as const } : {})
    });
  }
  const incomplete = () =>
    new Error(
      'goal_attachment_coverage_incomplete: Cite receipts covering every text range starting at offset 0 or every page of the requested attachment version, or report the readable scope.'
    );
  const groups = new Map<string, ReturnType<typeof attachmentTextSpans>>();
  for (const criterion of report.criteria) {
    if (!criterion.wholeAttachment) continue;
    const { attachmentId, contentDigest } = criterion.wholeAttachment;
    const reads = criterion.callIds.flatMap((id) => {
      const read = attachmentReads.get(id);
      return read?.attachmentId === attachmentId && read.contentDigest === contentDigest
        ? [read]
        : [];
    });
    if (reads.some((read) => read.coverage === 'complete')) continue;
    const spans = attachmentTextSpans(reads);
    if (coversAttachmentText(spans)) continue;
    const pages = new Set<number>();
    let pageCount: number | undefined;
    for (const read of reads) {
      // Rendered page receipts carry pageCount and pages at the top level.
      // A structured PDF read proves one page only for complete page text.
      const structure = read.structure as Record<string, unknown> | undefined;
      const target = read.target as Record<string, unknown> | undefined;
      const fullPageText =
        read.format === 'pdf' &&
        structure?.textExtraction === 'pdfjsPage' &&
        structure.textTruncated === false &&
        typeof read.text === 'string' &&
        read.text.trim() &&
        target &&
        Number.isSafeInteger(target.page);
      const count = fullPageText ? structure.pageCount : read.pageCount;
      const numbers = fullPageText
        ? [target.page]
        : Array.isArray(read.pages)
          ? read.pages.map((page) => page?.page)
          : [];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || !numbers.length)
        continue;
      if (pageCount !== undefined && pageCount !== count)
        throw new Error('goal_attachment_page_count_changed');
      pageCount = count;
      for (const page of numbers)
        if (typeof page === 'number' && Number.isSafeInteger(page) && page >= 1 && page <= count)
          pages.add(page);
    }
    if (pageCount !== undefined && pages.size === pageCount) continue;
    if (!spans.length) throw incomplete();
    const key = JSON.stringify([attachmentId, contentDigest, criterion.purpose ?? 'verification']);
    const group = groups.get(key);
    if (group) group.push(...spans);
    else groups.set(key, spans);
  }
  for (const spans of groups.values()) if (!coversAttachmentText(spans, true)) throw incomplete();
  return result;
}
