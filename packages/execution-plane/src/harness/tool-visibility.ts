import type { SessionEvent } from '@keeco/harness/runtime/session';
import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
import { hasToolResultFailure } from '../tool-result-preview.js';
import { skillReader, workspaceReader } from '../session-tool-roles.js';
import type { CallCorrelationRecord } from '@keeco/harness';
import type { PreToolDecision, ToolDefinition } from '@keeco/harness/runtime/tools';
import {
  keepsToolList,
  nativeDiscoveryNames,
  releasedToolNames,
  type ExecutionBinding
} from '@keeco/agent-runtime';
import type { ToolSchema } from '@keeco/harness/runtime/types';
import {
  catalogDetailTools,
  catalogSearchTools,
  type SessionCatalogItem,
  type SessionTaskMode
} from '@keeco/contracts';
import {
  defaultToolSearchBytes,
  toolDefinitionBytes,
  unloadedTools
} from '@keeco/plugin-platform/composition/portable';
import { taskModeAllowsTool } from './task-mode.js';
import { malformedEntryReason, toolDefinitionsText, toolDefinitionText } from './wire.js';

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
const nextTools = new WeakMap<ToolDefinition['execute'], { name: string; targets: string[] }>();
export function registerNextTools(tool: ToolDefinition, names: readonly string[]) {
  const domain = tool.name.split('.')[0] + '.';
  const targets = [...new Set(names)].filter(
    (name) => name.startsWith(domain) && name !== tool.name
  );
  nextTools.set(tool.execute, { name: tool.name, targets: targets.slice(0, 3) });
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
  /** Ranking vocabulary only; never shown. */
  keywords?: readonly string[];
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

const maxToolDefinitionBytes = 80 * 1024;
const toolVisibility = new WeakMap<object, NativeToolVisibility>();
export function registerToolVisibility(agent: object, visibility: NativeToolVisibility) {
  toolVisibility.set(agent, visibility);
}

/** Fit a load into the request before its receipt is committed. The receipt
 * records what left, so a recovered Run rebuilds the same tool list. A load the
 * model did not ask for only takes free room. */
export function fitLoadedTools(
  agent: object,
  result: Record<string, unknown>,
  automatic = false
): Record<string, unknown> {
  const visibility = toolVisibility.get(agent);
  if (!visibility || result.toolDiscovery !== 'catalog-v2' || !Array.isArray(result.loadedTools))
    return result;
  const { loaded, refused, released } = visibility.admit(
    result.loadedTools as string[],
    !automatic
  );
  if (automatic) return { ...result, loadedTools: loaded };
  if (!refused.length && !released.length) return result;
  const { nextTool, nextAction, ...rest } = result;
  return {
    ...rest,
    loadedTools: loaded,
    ...(refused.length
      ? { hasMore: true, more: [...refused, ...((result.more as object[] | undefined) ?? [])] }
      : nextTool === undefined
        ? {}
        : { nextTool }),
    ...(released.length ? { releasedTools: released } : {}),
    nextAction: [
      !refused.length
        ? nextAction
        : loaded.length
          ? 'One request has no room for every definition. Use the loaded operations first, then load what is missing by exact name.'
          : 'One request has no room for these definitions. Use the operations already available or load a smaller one.',
      released.length
        ? 'Operations in releasedTools were removed to make room. Load one again by exact name before calling it.'
        : ''
    ]
      .filter(Boolean)
      .join(' ')
  };
}

/** The loaded definitions as this session's conversation carries them. */
export function loadedDefinitionsText(agent: object | undefined, result: unknown) {
  const visibility = agent && toolVisibility.get(agent);
  const loaded = (result as { loadedTools?: unknown } | null | undefined)?.loadedTools;
  if (!visibility?.fixed || !Array.isArray(loaded)) return;
  const definitions = visibility.definitions(loaded as string[]);
  return definitions.length ? toolDefinitionsText(definitions) : undefined;
}

/**
 * Visibility only: dispatch continues to enforce the sealed capability binding.
 *
 * Tool definitions keep their first projected order within a Run. A definition
 * that becomes eligible later goes after the definitions already sent. Current
 * eligibility can still retract a definition. Definitions share one byte budget
 * per request; they leave only when a load needs their room.
 */
export class NativeToolVisibility {
  private readonly receipts = new Map<string, ToolDefinition['execute']>();
  private readonly names = new Set<string>();
  private readonly automatic = new Set<string>();
  private readonly released = new Set<string>();
  /** Definitions of the next request by size. */
  private readonly sizes = new Map<string, number>();
  /** Added to and removed from the next request since the last one. */
  private readonly promised = new Set<string>();
  private readonly leaving = new Set<string>();
  /** Loaded or called names, least recent first. */
  private readonly active = new Set<string>();
  private limit = maxToolDefinitionBytes;
  private sentBytes = 0;
  /** Eligible definitions the last request had no room for. */
  omitted: string[] = [];
  private presented?: Set<string>;
  private readonly order = new Map<string, number>();
  private readonly core = new Set([
    'tools.load',
    ...catalogSearchTools,
    'agent.result',
    'session.evidence.read',
    'agent.plan',
    'agent.finish'
  ]);
  /** Definitions that never leave to make room: the surface itself refers to them. */
  private readonly kept: ReadonlySet<string>;

  /** With start tools the list is fixed: it never shrinks to make room, and every other
   * definition is marked for the conversation. */
  constructor(
    initialTools: readonly string[] = [],
    private readonly lookup?: (name: string) => ToolDefinition | undefined,
    private readonly view: (schema: ToolSchema) => ToolSchema = (schema) => schema,
    baseline: readonly string[] = [],
    private readonly start?: readonly string[]
  ) {
    for (const name of [...initialTools, ...baseline, ...(start ?? [])]) this.names.add(name);
    this.kept = new Set([
      ...this.core,
      ...baseline,
      ...(skillReader ? [skillReader] : []),
      'catalog.consult',
      ...(workspaceReader ? [workspaceReader] : []),
      ...(start ?? [])
    ]);
  }

  get fixed() {
    return this.start !== undefined;
  }

  /** Definitions of loaded tools that the tool list itself does not carry. */
  definitions(names: readonly string[]) {
    return names.flatMap((name) => {
      const definition = this.kept.has(name) ? undefined : this.lookup?.(name);
      return definition ? [toolDefinitionText(this.view(definition))] : [];
    });
  }

  /** Definitions may take at most half of what the model accepts as input. */
  fitWithin(availableInputBytes: number) {
    this.limit = Math.min(maxToolDefinitionBytes, Math.floor(availableInputBytes / 2));
  }

  /** Bytes the next request adds to the last one. */
  growth() {
    // Loaded definitions of a fixed list are already part of the messages.
    return this.fixed ? 0 : this.total() - this.sentBytes;
  }

  touch(name: string) {
    this.active.delete(name);
    this.active.add(name);
  }

  private total() {
    let bytes = 0;
    for (const size of this.sizes.values()) bytes += size;
    return bytes;
  }

  private sizeOf({ name, description, parameters }: ToolSchema) {
    return toolDefinitionBytes(name, description, parameters);
  }

  private measure(name: string) {
    const definition = this.lookup?.(name);
    return definition ? this.sizeOf(this.view(definition)) : 0;
  }

  /** Reserve room for a load. A load already changes the tool list every request
   * starts with, so removing the least recently used definitions here costs no
   * further provider cache. */
  admit(names: readonly string[], makeRoom = true) {
    const loaded: string[] = [];
    const released: string[] = [];
    const refused: ReturnType<typeof unloadedTools> = [];
    if (this.fixed) {
      let bytes = 0;
      // New definitions come first, so the same load repeated always brings the rest.
      const held = (name: string) => Number(this.names.has(name));
      for (const name of [...names].sort((a, b) => held(a) - held(b))) {
        const size = this.kept.has(name) ? 0 : this.measure(name);
        if (size && bytes && bytes + size > this.limit / 2)
          refused.push(
            ...unloadedTools([{ id: name, description: this.lookup?.(name)?.description }])
          );
        else {
          bytes += size;
          loaded.push(name);
        }
      }
      return { loaded, refused, released };
    }
    const staying = new Set([...this.kept, ...this.promised, ...names]);
    for (const name of names) {
      if (!this.sizes.has(name)) {
        const size = this.measure(name);
        const recency = [...this.active];
        const candidates = [...(makeRoom ? this.sizes.keys() : [])]
          .filter((held) => !staying.has(held))
          .sort((a, b) => recency.indexOf(a) - recency.indexOf(b));
        let excess = this.total() + size - this.limit;
        const evicted: string[] = [];
        for (const held of candidates) {
          if (excess <= 0) break;
          excess -= this.sizes.get(held)!;
          evicted.push(held);
        }
        // Parallel loads commit in any order, so a name one of them removed waits
        // for the next request.
        if (excess > 0 || this.leaving.has(name)) {
          refused.push(
            ...unloadedTools([{ id: name, description: this.lookup?.(name)?.description }])
          );
          continue;
        }
        for (const held of evicted) {
          this.sizes.delete(held);
          this.leaving.add(held);
        }
        released.push(...evicted);
        this.sizes.set(name, size);
      }
      this.promised.add(name);
      this.touch(name);
      loaded.push(name);
    }
    return { loaded, refused, released };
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

  /** One hop from a selected entry or committed result. Only a later projection may admit it. */
  candidates(
    events: readonly SessionEvent[],
    entries: readonly string[] = [],
    initial: readonly string[] = []
  ) {
    const names = new Set<string>();
    const offer = (execute: ToolDefinition['execute'] | undefined) => {
      const rule = execute && nextTools.get(execute);
      if (!rule) return;
      const source = this.lookup?.(rule.name);
      if (
        source?.execute !== execute ||
        source?.executionPin?.capability !== rule.name ||
        source.executionPin.operation !== undefined ||
        this.released.has(rule.name)
      )
        return;
      for (const name of rule.targets) {
        if (names.size >= 3) break;
        const target = this.lookup?.(name);
        if (
          target?.name === name &&
          target.executionPin?.capability === name &&
          target.executionPin.operation === undefined &&
          !this.released.has(name)
        )
          names.add(name);
      }
    };
    let step: number | undefined;
    for (let i = events.length - 1; i >= 0 && names.size < 3; i--) {
      const event = events[i]!;
      if (event.type === 'user/message' || event.type === 'turn/end') break;
      if (event.type !== 'tool/result' || event.surfaceOp !== 'append') continue;
      if (step !== undefined && event.data.step !== step) break;
      step = event.data.step;
      if (!event.data.message.isError) offer(this.receipts.get(event.data.message.toolCallId));
    }
    if (step === undefined) {
      for (const name of entries) offer(this.lookup?.(name)?.execute);
      const first = events.findIndex((event) => event.type === 'user/message');
      if (
        !events.some(
          (event, index) =>
            event.type === 'tool/result' || (event.type === 'user/message' && index !== first)
        )
      )
        for (const name of initial) offer(this.lookup?.(name)?.execute);
    }
    return [...names];
  }

  private rememberSource(
    source: string,
    intent: Parameters<typeof nativeDiscoveryNames>[1],
    result: unknown,
    callId: string
  ) {
    if (
      !intent?.notDispatched &&
      intent?.executionPin?.capability === source &&
      intent.executionPin.operation === undefined
    ) {
      const tool = this.lookup?.(source);
      const ref = intent.arguments?.callId;
      // A page of a current-run receipt retains the original operation's available actions.
      const origin =
        source === 'agent.result' && typeof ref === 'string' && ref.startsWith('tool:')
          ? this.receipts.get(ref.slice(5))
          : tool?.name === source && nextTools.get(tool.execute)?.name === source
            ? tool.execute
            : undefined;
      if (origin && !hasToolResultFailure(result) && !toolResultPolicy(source)?.failed?.(result)) {
        this.receipts.set(callId, origin);
        if (this.receipts.size > 16) this.receipts.delete(this.receipts.keys().next().value!);
      }
    }
  }

  observeDiscovery(
    source: string,
    intent: Parameters<typeof nativeDiscoveryNames>[1],
    result: unknown,
    callId?: string
  ) {
    if (callId) this.rememberSource(source, intent, result, callId);
    const automatic = source !== 'tools.load';
    if (automatic && !isCatalogSource(this.lookup?.(source), source)) return;
    const loaded = nativeDiscoveryNames(source, intent, result);
    // A released definition stays callable for the response that already saw it.
    if (loaded.length && !automatic)
      for (const name of releasedToolNames(result)) {
        this.names.delete(name);
        this.automatic.delete(name);
        this.sizes.delete(name);
        this.released.add(name);
      }
    for (const name of loaded) {
      this.released.delete(name);
      this.touch(name);
      // An automatic load cannot authorize a sibling call in the same model
      // response. Publish it only after the next surface's live policy check.
      if (automatic && !this.names.has(name)) this.automatic.add(name);
      this.names.add(name);
      if (!automatic) this.presented?.add(name);
      if (!this.sizes.has(name)) this.sizes.set(name, this.measure(name));
    }
  }

  private remember(names: Iterable<string>) {
    for (const name of names) if (!this.order.has(name)) this.order.set(name, this.order.size);
  }

  restore(calls: readonly CallCorrelationRecord[], sessionId: string) {
    const pending: (() => void)[] = [];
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
          this.sizes.clear();
          for (const schema of input.request.tools as (ToolSchema | null)[])
            if (typeof schema?.name === 'string') {
              names.add(schema.name);
              this.sizes.set(schema.name, this.sizeOf(schema));
            }
          this.sentBytes = this.total();
          this.presented = names;
          if (this.fixed) for (const name of names) this.names.add(name);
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
      this.touch(call.providerOrTool);
      this.observeDiscovery(call.providerOrTool, call.intent, result.value);
      if (call.runtimeCallId)
        pending.push(() =>
          this.rememberSource(call.providerOrTool, call.intent, result.value, call.runtimeCallId!)
        );
    }
    // Deferred definitions get their trusted implementation only after reauthorization.
    return () => {
      for (const record of pending) record();
      pending.length = 0;
    };
  }

  project(
    schemas: ToolSchema[],
    continued?: ReadonlySet<string>,
    record = true,
    optional?: ReadonlySet<string>
  ) {
    const candidates = schemas
      .filter(
        ({ name }) =>
          this.core.has(name) ||
          (!this.released.has(name) &&
            ((this.names.has(name) && !this.automatic.has(name)) || continued?.has(name)))
      )
      .map((schema) => this.view(schema));
    if (this.fixed) return this.projectFixed(candidates, record);
    // What the model already holds stays. Anything new takes the room that is
    // left, smallest first, so one large definition cannot displace several.
    const sizes = new Map(candidates.map((schema) => [schema.name, this.sizeOf(schema)]));
    const extra = (name: string) => !this.names.has(name) && !!optional?.has(name);
    const holds = ({ name }: ToolSchema) =>
      this.kept.has(name) || (!extra(name) && !!this.presented?.has(name));
    let bytes = 0;
    for (const schema of candidates) if (holds(schema)) bytes += sizes.get(schema.name)!;
    let optionalBytes = 0;
    const omitted = new Set<string>();
    for (const schema of candidates
      .filter((schema) => !holds(schema))
      .sort(
        (a, b) =>
          Number(extra(a.name)) - Number(extra(b.name)) || sizes.get(a.name)! - sizes.get(b.name)!
      )) {
      const size = sizes.get(schema.name)!;
      const suggested = extra(schema.name);
      if (bytes + size > this.limit || (suggested && optionalBytes + size > defaultToolSearchBytes))
        omitted.add(schema.name);
      else {
        bytes += size;
        if (suggested) optionalBytes += size;
      }
    }
    const visible = candidates.filter(({ name }) => !omitted.has(name));
    const position = (schema: ToolSchema) => this.order.get(schema.name) ?? this.order.size;
    visible.sort((a, b) => position(a) - position(b));
    if (record) {
      this.presented = new Set(visible.map((schema) => schema.name));
      this.remember(this.presented);
      this.omitted = [...omitted].filter((name) => !extra(name));
      this.promised.clear();
      this.leaving.clear();
      this.sizes.clear();
      for (const name of this.presented) this.sizes.set(name, sizes.get(name)!);
      this.sentBytes = bytes;
    }
    return visible;
  }

  private projectFixed(candidates: ToolSchema[], record: boolean) {
    const position = (schema: ToolSchema) => this.order.get(schema.name) ?? this.order.size;
    const visible = candidates
      .map((schema) =>
        this.kept.has(schema.name) ? schema : { ...schema, deferLoading: true as const }
      )
      .sort((a, b) => position(a) - position(b));
    if (record) {
      this.presented = new Set(visible.map((schema) => schema.name));
      this.remember(this.presented);
      // The conversation now holds these definitions, so they stay callable.
      for (const name of this.presented) this.names.add(name);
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
  const malformed = keepsToolList(binding) && malformedEntryReason(name);
  if (malformed)
    return {
      kind: 'deny',
      reason: malformed,
      info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' }
    };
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
