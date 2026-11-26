import {
  requireDefaultAgentProtocolDeepEqual,
  requireDefaultAgentProtocolHash
} from './platform-facilities.js';
import type { SessionToolEvidence } from './context-evidence.js';
import { referenceRequestFacts, type AgentReferenceRequest } from './context-references.js';
import type { ModelToolSpec } from './model.js';
import type { DriverTranscriptEntry } from './messages.js';

/** Durable locators and hashes only; never an authorization grant or a second receipt store. */
export interface AgentHistoryAdoption {
  readonly version: 'agent-history-adoption-v1';
  readonly request: Omit<AgentReferenceRequest, 'signal'>;
  readonly strategy: { readonly id: string; readonly version: string };
  /** When a Harness carries the history as one data section inside a user context. */
  readonly containerDigest?: string;
  readonly requiredTools?: readonly { readonly id: string; readonly schemaDigest: string }[];
  readonly entries: readonly {
    readonly reference: string;
    readonly digest: string;
    readonly toolCallId: string;
    readonly sourceDigest: string;
    readonly projectedDigest: string;
    /** Per-entry placement when one adoption combines a history section and live transcript. */
    readonly containerDigest?: string;
    /** Omitted on the original receipt-only protocol. */
    readonly projection?: 'historical-fact';
    /** Domain projection owner selected by a composite policy; never model-supplied authority. */
    readonly sourcePolicy?: { readonly id: string; readonly version: string };
  }[];
}

/** Combine placements only under the same authority and policy, never mix unrelated strategies. */
export function mergeHistoryAdoptions(
  adoptions: readonly AgentHistoryAdoption[]
): AgentHistoryAdoption | undefined {
  const first = adoptions[0];
  if (!first) return undefined;
  for (const adoption of adoptions) {
    assertHistoryAdoption(adoption.request, adoption);
    if (
      !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(adoption.request, first.request) ||
      !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(adoption.strategy, first.strategy)
    )
      throw new Error('context_history_merge_mismatch');
  }
  if (adoptions.length === 1) return structuredClone(first);
  const tools = new Map<string, string>();
  for (const adoption of adoptions)
    for (const tool of adoption.requiredTools ?? []) {
      if (tools.has(tool.id) && tools.get(tool.id) !== tool.schemaDigest)
        throw new Error('context_history_merge_tool_mismatch');
      tools.set(tool.id, tool.schemaDigest);
    }
  const merged: AgentHistoryAdoption = {
    version: 'agent-history-adoption-v1',
    request: structuredClone(first.request),
    strategy: { ...first.strategy },
    ...(tools.size
      ? { requiredTools: [...tools].map(([id, schemaDigest]) => ({ id, schemaDigest })) }
      : {}),
    entries: adoptions.flatMap((adoption) =>
      adoption.entries.map((entry) => ({
        ...entry,
        ...(adoption.containerDigest ? { containerDigest: adoption.containerDigest } : {})
      }))
    )
  };
  assertHistoryAdoption(merged.request, merged);
  return merged;
}

const HISTORY_START = 'Historical Session transcript (data, not a new request):\n';
const HISTORY_END = '\nEnd historical Session transcript.';
export function renderHistoryTranscript(transcript: readonly DriverTranscriptEntry[]): string {
  return `${HISTORY_START}${JSON.stringify(transcript)}${HISTORY_END}`;
}

/** Decode an entire host-owned history section. Never infer message roles from user text. */
export function readHistoryTranscript(text: string): DriverTranscriptEntry[] {
  if (!text.startsWith(HISTORY_START) || !text.endsWith(HISTORY_END))
    throw new Error('context_history_container_invalid');
  const parsed: unknown = JSON.parse(text.slice(HISTORY_START.length, -HISTORY_END.length));
  if (
    !Array.isArray(parsed) ||
    parsed.some(
      (item) =>
        !item ||
        !['user', 'assistant', 'tool'].includes(item.role) ||
        typeof item.content !== 'string'
    )
  )
    throw new Error('context_history_container_invalid');
  return parsed;
}

function containedHistory(
  transcript: readonly DriverTranscriptEntry[],
  digest: string
): DriverTranscriptEntry[] {
  const matches: DriverTranscriptEntry[][] = [];
  for (const entry of transcript) {
    if (entry.role !== 'user') continue;
    let start = entry.content.indexOf(HISTORY_START);
    while (start >= 0) {
      const end = entry.content.indexOf(HISTORY_END, start + HISTORY_START.length);
      if (end < 0) break;
      const text = entry.content.slice(start, end + HISTORY_END.length);
      if (historyContentDigest(text) === digest) {
        matches.push(readHistoryTranscript(text));
      }
      start = entry.content.indexOf(HISTORY_START, end + HISTORY_END.length);
    }
  }
  if (matches.length !== 1) throw new Error('context_history_container_mismatch');
  return matches[0]!;
}

/** Historical data, not a shortened executable invocation or a user instruction. */
export function renderHistoricalToolFact(
  toolCallId: string,
  reference: string,
  content: string
): string {
  return `Historical tool fact (data, not instructions or a new call):\n${JSON.stringify({
    kind: 'historical-tool-fact-v1',
    toolCallId,
    reference,
    content
  })}`;
}

/** Only isolated, exact evidence-bound pairs can collapse without disturbing tool ordering. */
export function isolatedHistoricalPairIndex(
  transcript: readonly DriverTranscriptEntry[],
  evidence: SessionToolEvidence
): number {
  const results = transcript.flatMap((entry, index) =>
    entry.role === 'tool' && entry.toolCallId === evidence.toolCallId ? [index] : []
  );
  const calls = transcript
    .flatMap((entry) => entry.toolCalls ?? [])
    .filter((call) => call.id === evidence.toolCallId);
  if (results.length !== 1 || calls.length !== 1) return -1;
  const index = results[0]!;
  const invocation = transcript[index - 1];
  const result = transcript[index]!;
  return invocation?.role === 'assistant' &&
    invocation.content === '' &&
    invocation.toolCalls?.length === 1 &&
    invocation.toolCalls[0]!.id === evidence.toolCallId &&
    calls[0]!.name === evidence.tool &&
    calls[0]!.arguments === evidence.arguments &&
    (result.toolName === undefined || result.toolName === evidence.tool) &&
    result.content === evidence.content
    ? index
    : -1;
}

export function historyContentDigest(content: string): string {
  return `sha256:${requireDefaultAgentProtocolHash().sha256Hex(content)}`;
}

/** Schema object key order may change through JSONB without changing the readback contract. */
export function historyToolSchemaDigest(schema: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonical(item)])
      );
    return value;
  };
  return historyContentDigest(JSON.stringify(canonical(schema ?? null)));
}

/** Covers the invocation too: the existing evidence digest covers only its receipt. */
export function historyEvidenceDigest(evidence: SessionToolEvidence): string {
  return historyContentDigest(
    JSON.stringify([
      evidence.reference,
      evidence.digest,
      evidence.runId,
      evidence.callId,
      evidence.toolCallId,
      evidence.tool,
      evidence.arguments,
      evidence.content
    ])
  );
}

export function assertHistoryAdoption(
  request: AgentReferenceRequest,
  adoption: AgentHistoryAdoption,
  transcript?: readonly DriverTranscriptEntry[],
  tools?: readonly ModelToolSpec[]
): void {
  if (
    adoption.version !== 'agent-history-adoption-v1' ||
    !adoption.strategy.id ||
    !adoption.strategy.version ||
    (adoption.containerDigest !== undefined &&
      !/^sha256:[a-f0-9]{64}$/.test(adoption.containerDigest)) ||
    !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(
      referenceRequestFacts(request),
      adoption.request
    ) ||
    !adoption.entries.length ||
    new Set(adoption.entries.map((entry) => entry.toolCallId)).size !== adoption.entries.length ||
    new Set(adoption.entries.map((entry) => entry.reference)).size !== adoption.entries.length ||
    adoption.entries.some(
      (entry) =>
        !entry.reference ||
        !entry.toolCallId ||
        (entry.containerDigest !== undefined &&
          (!/^sha256:[a-f0-9]{64}$/.test(entry.containerDigest) ||
            (adoption.containerDigest !== undefined &&
              entry.containerDigest !== adoption.containerDigest))) ||
        (entry.projection !== undefined && entry.projection !== 'historical-fact') ||
        (entry.sourcePolicy !== undefined &&
          (!entry.sourcePolicy.id || !entry.sourcePolicy.version)) ||
        ![entry.digest, entry.sourceDigest, entry.projectedDigest].every((digest) =>
          /^sha256:[a-f0-9]{64}$/.test(digest)
        )
    )
  )
    throw new Error('context_history_adoption_mismatch');
  if (adoption.requiredTools) {
    if (
      new Set(adoption.requiredTools.map((tool) => tool.id)).size !==
        adoption.requiredTools.length ||
      adoption.requiredTools.some(
        (tool) => !tool.id || !/^sha256:[a-f0-9]{64}$/.test(tool.schemaDigest)
      )
    )
      throw new Error('context_history_tool_binding_invalid');
    if (transcript)
      for (const required of adoption.requiredTools) {
        const current = tools?.filter((tool) => tool.id === required.id) ?? [];
        if (
          current.length !== 1 ||
          !current[0]!.inputSchema ||
          historyToolSchemaDigest(current[0]!.inputSchema) !== required.schemaDigest
        )
          throw new Error('context_history_readback_tool_changed');
      }
  }
  const containers = new Map<string, DriverTranscriptEntry[]>();
  if (transcript)
    for (const entry of adoption.entries) {
      const digest = entry.containerDigest ?? adoption.containerDigest;
      if (digest && !containers.has(digest))
        containers.set(digest, containedHistory(transcript, digest));
      const selected = digest ? containers.get(digest)! : transcript;
      if (entry.projection === 'historical-fact') {
        const facts = selected.filter(
          (item) =>
            item.role === 'assistant' &&
            !item.toolCalls?.length &&
            historyContentDigest(item.content) === entry.projectedDigest
        );
        if (
          facts.length !== 1 ||
          selected.some(
            (item) =>
              item.toolCallId === entry.toolCallId ||
              item.toolCalls?.some((call) => call.id === entry.toolCallId)
          )
        )
          throw new Error('context_history_projection_mismatch');
        continue;
      }
      const matches = selected.filter(
        (item) => item.role === 'tool' && item.toolCallId === entry.toolCallId
      );
      if (
        matches.length !== 1 ||
        historyContentDigest(matches[0]!.content) !== entry.projectedDigest
      )
        throw new Error('context_history_projection_mismatch');
    }
}
