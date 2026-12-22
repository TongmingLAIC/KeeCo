import type { CallCorrelationRecord } from '@keeco/harness';
import type { PreToolDecision, ToolDefinition } from '@keeco/harness/runtime/tools';
import { nativeDiscoveryNames, type ExecutionBinding } from '@keeco/agent-runtime';
import type { ToolSchema } from '@keeco/harness/runtime/types';
import {
  catalogDetailTools,
  type SessionCatalogItem,
  type SessionTaskMode
} from '@keeco/contracts';
import { taskModeAllowsTool } from './task-mode.js';

type DiscoveryFilter = (
  runId: string,
  names: readonly string[],
  catalog?: readonly SessionCatalogSummary[]
) => Promise<ReadonlySet<string>>;

// Registration can copy definition metadata; the trusted implementation itself
// keeps its identity. A shadowing tool with the same name acquires no authority.
type InitialTools = (runId: string) => Promise<readonly string[]>;
const sessionInitialTools = new WeakMap<ToolDefinition['execute'], InitialTools>();
export function registerSessionInitialTools(tool: ToolDefinition, read: InitialTools) {
  sessionInitialTools.set(tool.execute, read);
}
export async function initialToolsForSession(tool: ToolDefinition | undefined, runId: string) {
  const read = tool && sessionInitialTools.get(tool.execute);
  return read ? read(runId).catch(() => []) : [];
}
const discoveryFilters = new WeakMap<ToolDefinition['execute'], DiscoveryFilter>();
const catalogSources = new WeakMap<ToolDefinition['execute'], string>();
export function registerCatalogSource(tool: ToolDefinition) {
  catalogSources.set(tool.execute, tool.name);
}
export function isCatalogSource(tool: ToolDefinition | undefined, name: string) {
  return (
    tool?.name === name &&
    tool.sideEffect === 'none' &&
    tool.executionPin?.capability === name &&
    tool.executionPin.operation === undefined &&
    catalogSources.get(tool.execute) === name
  );
}
export function hasDiscoveryFilter(tool: ToolDefinition | undefined): boolean {
  return !!tool && discoveryFilters.has(tool.execute);
}
export function registerDiscoveryFilter(tool: ToolDefinition, filter: DiscoveryFilter): void {
  discoveryFilters.set(tool.execute, filter);
}

export interface SessionCatalogSummary {
  kind: 'skill' | 'agent';
  file?: { path: string; expectedVersion: number };
  id: string;
  name: string;
  description: string;
  digest: string;
}
interface RuntimeCatalog {
  catalog: SessionCatalogSummary[];
  products?: SessionCatalogItem[];
  query?: string;
}
type CatalogReader = (runId: string, onDemand: boolean) => Promise<RuntimeCatalog>;
const catalogReaders = new WeakMap<ToolDefinition['execute'], CatalogReader>();
export function registerRuntimeCatalog(tool: ToolDefinition, read: CatalogReader) {
  catalogReaders.set(tool.execute, read);
}
export async function currentRuntimeCatalog(
  tool: ToolDefinition | undefined,
  runId: string,
  binding: ExecutionBinding
): Promise<RuntimeCatalog> {
  const read = tool && catalogReaders.get(tool.execute);
  const onDemand = binding.onDemandPluginContext === true;
  if (
    !read ||
    (!onDemand && !binding.catalogCandidates?.length && !binding.workspaceSkillDiscovery)
  )
    return { catalog: [] };
  const current = await read(runId, onDemand);
  const candidates = new Map(
    (binding.catalogCandidates ?? []).map((c) => [JSON.stringify([c.kind, c.id]), c.digest])
  );
  return {
    ...current,
    catalog: current.catalog.filter((c) =>
      c.file
        ? !onDemand && binding.workspaceSkillDiscovery && c.kind === 'skill'
        : candidates.get(JSON.stringify([c.kind, c.id])) === c.digest
    )
  };
}
/** Recheck historical callable names against this registration, execution binding
 * and current discovery policy. Fixed operations use their callable alias for
 * discovery and their capability/operation pair for the binding check. */
export async function discoverContinuedTools(
  names: readonly string[],
  binding: ExecutionBinding,
  runId: string,
  lookup: (name: string) => ToolDefinition | undefined,
  signal?: AbortSignal,
  catalog?: readonly SessionCatalogSummary[]
): Promise<ReadonlySet<string>> {
  const discovery = lookup('tools.load');
  const filter = discovery && discoveryFilters.get(discovery.execute);
  if (!filter || !names.length) return new Set();
  const candidates = names.filter((name) => {
    const definition = lookup(name);
    if (catalogDetailTools.includes(name) && !isCatalogSource(definition, name)) return false;
    const pin = definition?.executionPin;
    return (
      pin &&
      binding.tools.some(
        (tool) =>
          tool.capability === pin.capability &&
          (pin.operation === undefined || tool.operations.includes(pin.operation))
      )
    );
  });
  try {
    const allowed = candidates.length
      ? await filter(runId, candidates, catalog)
      : new Set<string>();
    signal?.throwIfAborted();
    return new Set(candidates.filter((name) => allowed.has(name)));
  } catch {
    signal?.throwIfAborted();
    return new Set();
  }
}

/**
 * Visibility only: dispatch continues to enforce the sealed capability binding.
 *
 * Tool definitions keep their first projected order within a Run. A definition
 * that becomes eligible later goes after the definitions already sent. Current
 * eligibility can still retract a definition.
 */
export class NativeToolVisibility {
  private readonly names = new Set<string>();
  private readonly automatic = new Set<string>();
  private presented?: Set<string>;
  private readonly order = new Map<string, number>();
  private readonly core = new Set([
    'tools.load',
    'catalog.search',
    'agent.result',
    'session.evidence.read',
    'agent.plan',
    'agent.finish'
  ]);

  constructor(
    initialTools: readonly string[] = [],
    private readonly lookup?: (name: string) => ToolDefinition | undefined
  ) {
    for (const name of initialTools) this.names.add(name);
  }

  loadedTools() {
    return this.names.values();
  }

  automaticTools() {
    return this.automatic.values();
  }

  includes(name: string) {
    return this.names.has(name);
  }

  loaded(name: string) {
    return this.core.has(name) || (this.presented ?? this.names).has(name);
  }

  observe(capability: string | undefined, operation: string | undefined, result: unknown) {
    if (capability !== 'tools.load' || operation !== undefined) return;
    this.observeDiscovery(capability, { executionPin: { capability } }, result);
  }

  observeDiscovery(
    source: string,
    intent: Parameters<typeof nativeDiscoveryNames>[1],
    result: unknown
  ) {
    const automatic = source !== 'tools.load';
    if (automatic && !isCatalogSource(this.lookup?.(source), source)) return;
    for (const name of nativeDiscoveryNames(source, intent, result)) {
      // An automatic load cannot authorize a sibling call in the same model
      // response. Publish it only after the next surface's live policy check.
      if (automatic && !this.names.has(name)) this.automatic.add(name);
      this.names.add(name);
      if (!automatic) this.presented?.add(name);
    }
  }

  private remember(names: Iterable<string>) {
    for (const name of names) if (!this.order.has(name)) this.order.set(name, this.order.size);
  }

  restore(calls: readonly CallCorrelationRecord[], sessionId: string) {
    for (const call of calls) {
      if (call.kind === 'model') {
        const input = call.modelInput;
        if (
          input?.request.sessionId === sessionId &&
          input.request.purpose == null &&
          !input.entry?.supersededBy &&
          Array.isArray(input.request.tools)
        ) {
          const names = new Set<string>();
          for (const schema of input.request.tools) {
            const name = (schema as Partial<ToolSchema> | null)?.name;
            if (typeof name === 'string') names.add(name);
          }
          this.presented = names;
          this.remember(names);
          // Older Runs can have recorded a different order on a later request.
          // Keep that request replayable while retaining the slots of retracted tools.
          const slots = [...names].map((name) => this.order.get(name)!).sort((a, b) => a - b);
          let index = 0;
          for (const name of names) this.order.set(name, slots[index++]!);
        }
        continue;
      }
      if (
        call.kind !== 'tool' ||
        call.intent?.notDispatched ||
        (call.dispatchState !== undefined && call.dispatchState !== 'completed') ||
        call.receipt?.outcome !== 'succeeded' ||
        call.receipt.toolResultVersion !== 'native-tool-result-v1'
      )
        continue;
      const result = call.receipt.result as { isError?: unknown; value?: unknown } | undefined;
      if (result?.isError !== false) continue;
      this.observeDiscovery(call.providerOrTool, call.intent, result.value);
    }
  }

  project(schemas: ToolSchema[], continued?: ReadonlySet<string>, record = true) {
    const visible = schemas.filter(
      (schema) =>
        this.core.has(schema.name) ||
        (this.names.has(schema.name) && !this.automatic.has(schema.name)) ||
        continued?.has(schema.name)
    );
    const position = (schema: ToolSchema) => this.order.get(schema.name) ?? this.order.size;
    visible.sort((a, b) => position(a) - position(b));
    if (record) {
      this.presented = new Set(visible.map((schema) => schema.name));
      this.remember(this.presented);
    }
    return visible;
  }
}

function nearName(a: string, b: string) {
  if (a.length < 4 || a.length > 256 || Math.abs(a.length - b.length) > 1) return false;
  if (a.replace(/[_.-]/g, '') === b.replace(/[_.-]/g, '')) return true;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
}

/** Suggestions are a fresh discovery read. A denied name and a missing name must look alike. */
export async function toolAvailabilityRefusal(input: {
  name: string;
  binding: ExecutionBinding;
  mode: SessionTaskMode | undefined;
  runId: string;
  lookup: (name: string) => ToolDefinition | undefined;
  names: () => Iterable<string>;
  loaded: boolean;
  signal: AbortSignal;
}): Promise<Extract<PreToolDecision, { kind: 'deny' }> | undefined> {
  const { name, binding, runId, lookup, signal } = input;
  const discovery = lookup('tools.load');
  const canLoad =
    hasDiscoveryFilter(discovery) &&
    discovery?.executionPin?.capability === 'tools.load' &&
    binding.tools.some((tool) => tool.capability === 'tools.load');
  const modeAllows = (id: string) => taskModeAllowsTool(input.mode, lookup(id));
  const nearby = canLoad
    ? [...new Set(input.names())].filter(
        (item) => item !== name && nearName(name, item) && modeAllows(item)
      )
    : [];
  const allowed = canLoad
    ? await discoverContinuedTools([name, ...nearby], binding, runId, lookup, signal)
    : new Set<string>();
  if (canLoad && allowed.has(name)) {
    if (input.loaded || !modeAllows(name)) return;
    return {
      kind: 'deny',
      reason:
        '当前会话尚未加载此工具。请用 tools.load 的 names 加载准确名称，核对定义后再调用。本次未执行。',
      info: { name: 'ToolNotLoadedError', code: 'TOOL_NOT_LOADED' }
    };
  }
  const suggestion = nearby.find((item) => allowed.has(item));
  return {
    kind: 'deny',
    reason:
      '当前会话找不到可用的同名工具，本次未执行。' +
      (suggestion
        ? `请用 tools.load 核对相近名称 ${JSON.stringify(suggestion)} 的用途和参数。`
        : canLoad
          ? '请用 tools.load 的 query 按用途查找。'
          : '请核对当前可用的工具定义。'),
    info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' }
  };
}
