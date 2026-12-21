import type { ModelToolSpec } from '@keeco/agent-runtime';
import {
  catalogContractEvaluator,
  createCapabilityScorer,
  hasCatalogContractIntent,
  isCatalogKindQuery,
  sessionCatalogContracts,
  type CatalogCapabilityContract,
  type SessionCatalogItem,
  type SessionCatalogQuery
} from '@keeco/contracts';
import { defaultToolSearchLimit, rankToolQuery } from './discovery.js';
import { operationInterface, operationParameters } from './resource-details.js';

function separateWords(label: string) {
  return label.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');
}

export function catalogOperations(
  query: SessionCatalogQuery | undefined,
  tools: readonly ModelToolSpec[],
  owns: (item: SessionCatalogItem, tool: ModelToolSpec) => boolean,
  displayName: (tool: ModelToolSpec) => string,
  readOnly: (tool: ModelToolSpec) => boolean | undefined,
  filter?: (names: string[]) => Promise<ReadonlySet<string>>
) {
  const text = query?.source === 'host' && !query.reviewRequests ? query.query : undefined;
  const normalized = text?.normalize('NFKC').toLowerCase();
  const evaluate =
    text && !isCatalogKindQuery(text) && hasCatalogContractIntent(text)
      ? catalogContractEvaluator(text)
      : undefined;
  // A binding supplies candidate names only. Never use a denied tool's schema, copy
  // or frequency to score another result. Visibility is local to this search.
  const visible = new Map<string, boolean>();
  const contracts = new Map<ModelToolSpec, CatalogCapabilityContract>();
  const ownerKey = (item: SessionCatalogItem) =>
    JSON.stringify([item.kind, item.id, item.providerKey, item.revision]);
  const rejected = new Set<string>();
  const possible = new Map<ModelToolSpec, boolean>();
  const allowsOwner = (item: SessionCatalogItem) => !rejected.size || !rejected.has(ownerKey(item));
  const contract = (tool: ModelToolSpec) => {
    let value = contracts.get(tool);
    if (!value) {
      const policy = readOnly(tool);
      value = {
        operation: tool.operation ?? tool.id,
        volatile: true,
        ...operationInterface(tool),
        ...(policy === undefined ? {} : { readOnly: policy })
      };
      contracts.set(tool, value);
    }
    return value;
  };
  const compatible = (tool: ModelToolSpec) =>
    !evaluate ||
    tool.id.toLowerCase() === normalized ||
    (possible.get(tool) !== false && evaluate([contract(tool)]) >= 0);
  async function authorize(candidates: readonly ModelToolSpec[], read?: string) {
    if (!filter) return candidates;
    const pending = candidates.map((tool) => tool.id).filter((id) => !visible.has(id));
    // Share the policy lookup without letting the detail tool enter operation ranking.
    if (read && !visible.has(read)) pending.push(read);
    if (pending.length) {
      const allowed = await filter(pending);
      for (const id of pending) visible.set(id, allowed.has(id));
    }
    return candidates.filter((tool) => visible.get(tool.id));
  }
  const scorer = text ? createCapabilityScorer(text, []) : undefined;
  const mention = (label: string) => {
    const name = separateWords(label).toLowerCase();
    return (
      scorer?.score({
        name,
        nameTokens: new Set(name.split(/[^\p{L}\p{N}]+/u)),
        description: '',
        schema: ''
      }).score ?? 0
    );
  };
  const nameScores = new Map<ModelToolSpec, number>();
  const named = (tool: ModelToolSpec) => {
    let score = nameScores.get(tool);
    if (score === undefined) {
      score =
        tool.id.toLowerCase() === normalized || tool.operation?.toLowerCase() === normalized
          ? Infinity
          : mention([tool.id, tool.operation, displayName(tool)].join(' '));
      nameScores.set(tool, score);
    }
    return score;
  };
  if (query && evaluate && tools.length) {
    const project: NonNullable<SessionCatalogQuery[typeof sessionCatalogContracts]> = async (
      rows
    ) => {
      const result = new Map<SessionCatalogItem, CatalogCapabilityContract[]>();
      const ready = rows.filter(
        (row) =>
          row.status === 'ready' &&
          (row.kind === 'mcp' || row.kind === 'plugin') &&
          (!query.kind || query.kind === row.kind) &&
          (!query.kinds || query.kinds.includes(row.kind))
      );
      if (
        ready.some(
          (row) => row.id.toLowerCase() === normalized || row.name.toLowerCase() === normalized
        )
      )
        return result;
      const products = ready.filter((row) => mention(row.name));
      const candidates = new Map<ModelToolSpec, SessionCatalogItem[]>();
      for (const tool of tools) {
        const rows = named(tool) ? ready : products;
        if (!rows.length) continue;
        const owners = rows.filter((row) => owns(row, tool));
        if (owners.length) candidates.set(tool, owners);
      }
      const allowed = await authorize([...candidates.keys()]);
      for (const tool of allowed) {
        for (const row of candidates.get(tool)!) {
          const entries = result.get(row) ?? [];
          entries.push(contract(tool));
          result.set(row, entries);
        }
      }
      // Operation fallback sees a fresh product projection. An untyped sibling
      // cannot restore an owner whose named operation failed its contract.
      for (const [row, entries] of result) {
        if (entries.length > 1 && evaluate(entries) < 0) rejected.add(ownerKey(row));
      }
      for (const tool of allowed) {
        if (!possible.get(tool)) possible.set(tool, candidates.get(tool)!.some(allowsOwner));
      }
      return result;
    };
    Object.defineProperty(query, sessionCatalogContracts, { value: project });
  }
  // Preserve the declared name and its word boundaries in both ranking passes.
  // The definition itself (including examples and defaults) stays with tools.load.
  const searchable = (tool: ModelToolSpec): ModelToolSpec => {
    const projected = contracts.get(tool);
    return {
      id: tool.id,
      operation: [tool.operation, separateWords(tool.operation ?? tool.id)].join(' '),
      description: [displayName(tool), tool.description].join(' ').trim(),
      inputSchema: projected
        ? { parameters: projected.parameters, inputs: projected.inputs, outputs: projected.outputs }
        : { parameters: operationParameters(tool) }
    };
  };
  const candidate = (tool: ModelToolSpec) => !filter || visible.has(tool.id) || named(tool) > 0;
  return {
    authorize,
    canRead: (name: string) => !filter || visible.get(name) === true,
    allowsOwner,
    compatible,
    candidate,
    async rank(
      operations: readonly ModelToolSpec[],
      page: readonly SessionCatalogItem[],
      fallback: boolean,
      read?: string
    ) {
      const candidates = operations.filter(
        (tool) => candidate(tool) || page.some((row) => row.status === 'ready' && owns(row, tool))
      );
      const rank = (allowed: readonly ModelToolSpec[]) =>
        rankToolQuery(
          allowed.filter(compatible).map(searchable),
          { query: text! },
          { catalogFallback: fallback }
        ).names;
      if (!filter || page.length || candidates.length <= defaultToolSearchLimit)
        return rank(await authorize(candidates, read));
      const admitted: ModelToolSpec[] = [];
      const ordered = candidates.toSorted((a, b) => named(b) - named(a));
      let nextRank = defaultToolSearchLimit;
      for (let start = 0; start < ordered.length; start += defaultToolSearchLimit) {
        admitted.push(...(await authorize(ordered.slice(start, start + defaultToolSearchLimit))));
        // Compare the same number of admitted names regardless of how many were denied.
        if (admitted.length >= nextRank) {
          const names = rank(admitted.slice(0, nextRank));
          if (names.length >= defaultToolSearchLimit) return names;
          nextRank *= 2;
        }
      }
      return rank(admitted);
    }
  };
}
