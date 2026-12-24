import { utf8ByteLength } from '@keeco/contracts/utf8';
import {
  assertHistoryAdoption,
  isolatedHistoricalPairIndex,
  renderHistoricalToolFact,
  type AgentContextAssemblyRequest,
  type AgentHistoryAdoption,
  type SessionToolEvidence,
  type ModelMessage
} from '@keeco/agent-protocol';
import type { AgentContextStrategy } from './index.js';
import { requireDefaultAgentProtocolDeepEqual } from '@keeco/agent-protocol/platform-facilities';
const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentProtocolDeepEqual().deepStrictEqual(left, right);

export const DEFAULT_INLINE_RESULT_BYTES = 32 * 1024;
export interface ToolResultBudget {
  maxInlineBytes: number;
  clearOlderResults: boolean;
}

/** A complete exchange is a boundary; pending, interleaved and ambiguous calls keep full input. */
export function eligibleWorkingSetResults(
  transcript: readonly ModelMessage[],
  recentExchanges = 2,
  budget?: ToolResultBudget
): ReadonlySet<number> {
  if (!Number.isSafeInteger(recentExchanges) || recentExchanges < 1)
    throw new Error('working_set_window_invalid');
  const seen = new Set<string>();
  const exchanges: number[][] = [];
  for (let index = 0; index < transcript.length; index++) {
    const entry = transcript[index]!;
    if (entry.role === 'tool') return new Set();
    if (!entry.toolCalls?.length) continue;
    if (entry.role !== 'assistant') return new Set();
    const pending = new Map<string, string>();
    for (const call of entry.toolCalls) {
      if (!call.id || seen.has(call.id)) return new Set();
      seen.add(call.id);
      pending.set(call.id, call.name);
    }
    const results: number[] = [];
    while (pending.size) {
      const result = transcript[++index];
      if (
        !result ||
        result.role !== 'tool' ||
        !result.toolCallId ||
        !pending.has(result.toolCallId) ||
        result.toolCalls?.length ||
        (result.toolName !== undefined && result.toolName !== pending.get(result.toolCallId))
      )
        return new Set();
      pending.delete(result.toolCallId);
      results.push(index);
    }
    exchanges.push(results);
  }
  return new Set(
    exchanges.flatMap((indices, group) => {
      const old = group < exchanges.length - recentExchanges;
      return indices.filter((index) => {
        const entry = transcript[index]!;
        if (entry.contentParts?.length) return false;
        return (
          (old && (budget?.clearOlderResults ?? true)) ||
          (budget !== undefined && utf8ByteLength(entry.content) > budget.maxInlineBytes)
        );
      });
    })
  );
}

/** Keep verbatim sibling calls and their ordered results. Never split provider reasoning across two calls. */
export function exchangeFactPatch(
  transcript: readonly ModelMessage[],
  evidence: SessionToolEvidence,
  fact: string,
  receiptView?: string
) {
  const index = transcript.findIndex(
    (entry) => entry.role === 'tool' && entry.toolCallId === evidence.toolCallId
  );
  if (!eligibleWorkingSetResults(transcript).has(index)) return;
  let start = index - 1;
  while (transcript[start]?.role === 'tool') start--;
  const invocation = transcript[start]!;
  const { toolCalls: calls, ...intro } = invocation;
  if (!calls || invocation.contentParts) return;
  const position = index - start - 1;
  const call = calls[position]!;
  const results = transcript.slice(start + 1, start + 1 + calls.length);
  if (
    results.some((result, i) => result.contentParts || result.toolCallId !== calls[i]!.id) ||
    results[position]!.isError ||
    results[position]!.content !== evidence.content ||
    call.name !== evidence.tool ||
    call.arguments !== evidence.arguments
  )
    return;
  const before = calls.slice(0, position);
  const after = calls.slice(position + 1);
  if (before.length && after.length && invocation.reasoning !== undefined) return;
  const entries: ModelMessage[] = [];
  if (before.length) entries.push({ ...intro, toolCalls: before }, ...results.slice(0, position));
  else if (intro.content)
    entries.push(after.length ? { role: 'assistant', content: intro.content } : intro);
  entries.push(
    !entries.length && !after.length
      ? { ...intro, content: fact }
      : { role: 'assistant', content: fact }
  );
  if (after.length)
    entries.push({ ...intro, content: '', toolCalls: after }, ...results.slice(position + 1));
  if (receiptView !== undefined)
    results[position] = { ...results[position]!, content: receiptView };
  const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));
  if (bytes(entries) >= bytes([invocation, ...results])) return;
  return { start, count: 1 + calls.length, entries };
}

/** Exact-reading policy: every original message and tool exchange survives unchanged. */
export const originalFirstStrategy: AgentContextStrategy = {
  id: 'original-first-v1',
  version: 'original-first-v1',
  async project() {
    return [];
  }
};

/** Select authorized, losslessly recoverable views. Sources own semantics; this policy owns recency. */
export function workingSetStrategy(
  sources: readonly AgentContextStrategy[],
  options: { recentExchanges?: number; id?: string } = {}
): AgentContextStrategy {
  const recent = options.recentExchanges ?? 2;
  const id = options.id ?? 'working-set-v1';
  eligibleWorkingSetResults([], recent);
  const owners = new Map(
    sources.map((source) => [
      source.id,
      {
        source,
        id: source.id,
        version: source.version,
        requiredTools: structuredClone(source.requiredTools ?? []),
        project: source.project,
        validate: source.validate
      }
    ])
  );
  if (
    owners.size !== sources.length ||
    [...owners.values()].some(
      (owner) => !owner.id || !owner.version || !owner.validate || owner.id === id
    )
  )
    throw new Error('working_set_source_invalid');
  const intact = () => {
    for (const owner of owners.values())
      if (
        owner.source.id !== owner.id ||
        owner.source.version !== owner.version ||
        !isDeepStrictEqual(owner.source.requiredTools ?? [], owner.requiredTools) ||
        owner.source.project !== owner.project ||
        owner.source.validate !== owner.validate
      )
        throw new Error('working_set_source_changed');
  };
  return {
    id,
    version: `${id}/recent-${recent}`,
    async project(request) {
      intact();
      request.signal?.throwIfAborted();
      const eligible = eligibleWorkingSetResults(
        request.transcript,
        recent,
        request.toolResultBudget
      );
      const older = eligibleWorkingSetResults(request.transcript, recent);
      if (!eligible.size) return [];
      const { signal, ...facts } = request;
      const results = await Promise.all(
        [...owners.values()].map(async (owner) => ({
          owner,
          proposals: await owner.project.call(owner.source, {
            ...structuredClone(facts),
            ...(signal ? { signal } : {})
          })
        }))
      );
      request.signal?.throwIfAborted();
      intact();
      const selected: Awaited<ReturnType<AgentContextStrategy['project']>>[number][] = [];
      const seen = new Set<string>();
      for (const { owner, proposals } of results)
        for (const proposal of proposals) {
          const matches = request.transcript.flatMap((entry, index) =>
            entry.role === 'tool' &&
            entry.toolCallId === proposal.toolCallId &&
            entry.content === proposal.expectedContent
              ? [index]
              : []
          );
          if (matches.length !== 1 || !eligible.has(matches[0]!)) continue;
          // Oversized recent results keep their original invocation and result pairing.
          if (proposal.projection === 'historical-fact' && !older.has(matches[0]!)) continue;
          if (proposal.sourcePolicy) throw new Error('working_set_nested_policy_unsupported');
          const tools = [...new Set([...owner.requiredTools, ...(proposal.requiredTools ?? [])])];
          if (
            tools.some(
              (id) =>
                request.tools?.filter((tool) => tool.id === id && tool.inputSchema).length !== 1
            )
          )
            continue;
          if (!smallerView(request, proposal, matches[0]!)) continue;
          if (seen.has(proposal.toolCallId)) throw new Error('working_set_source_ambiguous');
          seen.add(proposal.toolCallId);
          selected.push({
            ...proposal,
            requiredTools: tools,
            sourcePolicy: { id: owner.id, version: owner.version }
          });
        }
      return selected;
    },
    async validate(request, adoption) {
      intact();
      request.signal?.throwIfAborted();
      assertHistoryAdoption(request, adoption);
      const groups = new Map<string, AgentHistoryAdoption['entries'][number][]>();
      for (const entry of adoption.entries) {
        const owner = entry.sourcePolicy && owners.get(entry.sourcePolicy.id);
        if (!owner || owner.version !== entry.sourcePolicy!.version)
          throw new Error('working_set_source_unavailable');
        const entries = groups.get(owner.id) ?? [];
        const { sourcePolicy: _sourcePolicy, ...fact } = entry;
        entries.push(fact);
        groups.set(owner.id, entries);
      }
      await Promise.all(
        [...groups].map(async ([id, entries]) => {
          const owner = owners.get(id)!;
          await owner.validate!.call(owner.source, request, {
            ...adoption,
            strategy: { id: owner.id, version: owner.version },
            entries
          });
        })
      );
      request.signal?.throwIfAborted();
      intact();
    }
  };
}

function smallerView(
  request: AgentContextAssemblyRequest,
  proposal: Awaited<ReturnType<AgentContextStrategy['project']>>[number],
  resultIndex: number
): boolean {
  const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));
  if (proposal.projection !== 'historical-fact')
    return bytes(proposal.content) < bytes(proposal.expectedContent);
  const evidence =
    proposal.source?.evidence ??
    request.historicalEvidence?.find(
      (entry) =>
        entry.toolCallId === proposal.toolCallId && entry.content === proposal.expectedContent
    );
  if (proposal.preserveExchange && proposal.source)
    return !!exchangeFactPatch(
      request.transcript,
      proposal.source.evidence,
      renderHistoricalToolFact(
        proposal.toolCallId,
        proposal.source.evidence.reference,
        proposal.content
      )
    );
  if (!evidence || isolatedHistoricalPairIndex(request.transcript, evidence) !== resultIndex)
    return false;
  return (
    bytes([
      {
        role: 'assistant',
        content: renderHistoricalToolFact(proposal.toolCallId, evidence.reference, proposal.content)
      }
    ]) < bytes(request.transcript.slice(resultIndex - 1, resultIndex + 1))
  );
}
