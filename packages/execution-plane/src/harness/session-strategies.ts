import type { ExecutionBinding } from '@keeco/agent-runtime';
import { catalogDiscoveryTools, rankSessionCatalog } from '@keeco/contracts';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { PromptAssembly } from '@keeco/harness/runtime/context';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { parseResourceMemoryMaterials } from '@keeco/plugins/memory/materials';
import { nativeReferenceAssembly } from './context.js';
import {
  currentRuntimeCatalog,
  discoverContinuedTools,
  type SessionCatalogSummary
} from './tool-visibility.js';
import { boundProductSummaries, type CapabilityEntry } from './capability-context.js';

interface Assembly {
  agent: Agent;
  binding: ExecutionBinding;
  runId: string;
  sessionId: string;
  events: readonly SessionEvent[];
  signal: AbortSignal;
  result: PromptAssembly;
  catalog: SessionCatalogSummary[];
  products: CapabilityEntry[];
  canDelegate: boolean;
}

function memoryChoices(input: Assembly) {
  const source = nativeReferenceAssembly(input.result.contexts, input.runId);
  const principal = input.binding.principal;
  if (!source || source.assembly.request.sessionId !== input.sessionId) return;
  const memory = source.assembly.references.filter((ref) => ref.id === 'keeco.core-memory');
  if (memory.length !== 1 || !memory[0]?.content) return;
  const { scope, materials, selection } = parseResourceMemoryMaterials(
    JSON.parse(memory[0].content)
  );
  if (
    !selection ||
    scope.sessionId !== input.sessionId ||
    scope.tenantId !== principal.tenantId ||
    scope.userId !== principal.subject.id
  )
    return;
  const entries = materials
    .flatMap((item, index) =>
      item.source.part === 'entry' && item.text.trim()
        ? [{ index, text: item.text.slice(0, 480) }]
        : []
    )
    .slice(0, 8);
  if (entries.length < 2) return;
  return { entries, validate: source.validate };
}

function catalogChoices(
  input: Assembly,
  catalog: SessionCatalogSummary[],
  products: CapabilityEntry[]
) {
  const tools = new Set(input.result.tools.map((t) => t.name));
  const skills = catalog.flatMap((entry): CapabilityEntry[] =>
    entry.kind === 'skill' && tools.has(entry.file ? 'workspace.files.read' : 'skill.read')
      ? [{ kind: 'skill', id: entry.id, name: entry.name, description: entry.description }]
      : []
  );
  return input.binding.onDemandPluginContext &&
    tools.has('catalog.search') &&
    tools.has('tools.load')
    ? [...skills, ...products]
    : skills;
}

export async function applySessionStrategies(
  input: Assembly
): Promise<CapabilityEntry | undefined> {
  const { agent, events, binding, runId, result, signal } = input;
  const service = agent.ctx.get('strategyDecisions');
  const principal = binding.principal;
  if (!service || principal.subject.kind !== 'user') return;
  const user = events.findLast((e) => e.type === 'user/message' && e.data.source.kind === 'user');
  const start = events.findLast((e) => e.type === 'turn/start');
  if (
    !start ||
    user?.type !== 'user/message' ||
    events.some(
      (e) => e.seq > user.seq && (e.type === 'turn/end' || e.type === 'assistant/message')
    )
  )
    return;
  const text = user.data.content
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join(' ')
    .trim();
  if (!text || text.length > 4000) return;
  const source = { agent, seq: user.seq, turn: start.data.turn };
  const models = await service.bindings(principal).catch(() => undefined);
  signal.throwIfAborted();
  if (!models) return;
  const lookup = (name: string) => agent.ctx.tools.get(name, agent);
  const liveTools = async (names: string[], active: AbortSignal) => {
    const visible = await discoverContinuedTools(
      names,
      binding,
      runId,
      lookup,
      active,
      input.catalog
    );
    if (names.some((name) => !visible.has(name))) throw new Error('decision_visibility_changed');
  };
  const common = { principal, text, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) };
  if (
    models.delegation &&
    input.canDelegate &&
    /分别|分工|协作|独立|对比|并行|同时|分头|两组|多方|parallel|independent|compare|coordinate/iu.test(
      text
    ) &&
    !/(?:不要|别|禁止|无需|不能|不得|不许).{0,8}(?:委派|分工|协作|并行|转交)|do not delegate|don't delegate/iu.test(
      text
    )
  ) {
    const index = await service.select(
      {
        ...common,
        purpose: 'delegation',
        candidates: ['independent parallel tasks', 'dependent steps in sequence'],
        validate: (active) => liveTools(['session.delegate'], active)
      },
      source
    );
    if (index !== undefined)
      result.contexts.push({
        name: 'keeco-delegation-advice',
        interpolate: false,
        text:
          index === 0
            ? 'Consider delegating independent parts in parallel. Verify scope and dependencies first. Keep shared writes sequential.'
            : 'The parts may depend on one another. Establish prerequisites first and pass only authorized results to later tasks.'
      });
  }
  if (models.context && !common.signal.aborted) {
    const memory = memoryChoices(input);
    if (memory) {
      const index = await service.select(
        {
          ...common,
          purpose: 'context',
          candidates: memory.entries.map((e) => e.text),
          validate: memory.validate
        },
        source
      );
      if (index !== undefined)
        result.contexts.push({
          name: 'keeco-reference-priority',
          interpolate: false,
          text:
            'Among optional keeco.core-memory materials, consider item ' +
            (memory.entries[index]!.index + 1) +
            ' first (1-based). The current request takes precedence.'
        });
    }
  }
  if (!models.capabilities || common.signal.aborted) return;
  const items = catalogChoices(input, input.catalog, input.products);
  const tools = result.tools
    .filter(
      (tool) =>
        ![
          'tools.load',
          'skill.read',
          ...catalogDiscoveryTools,
          'catalog.consult',
          'session.delegate'
        ].includes(tool.name)
    )
    .map((tool) => ({
      kind: 'plugin' as const,
      id: tool.name,
      name: tool.name,
      description: tool.description,
      tool: true
    }));
  const { rows } = rankSessionCatalog([...items, ...tools], text.slice(0, 500));
  const shortlist = rows.slice(0, 8);
  if (shortlist.length < 2 || shortlist.some((item) => text.includes(item.name))) return;
  const validate = async (active: AbortSignal) => {
    const names = shortlist.flatMap((item) => ('tool' in item ? [item.name] : []));
    if (names.length) await liveTools(names, active);
    if (names.length === shortlist.length) return;
    const current = await currentRuntimeCatalog(lookup('tools.load'), runId, binding);
    const entries = catalogChoices(
      input,
      current.catalog,
      boundProductSummaries(current.products ?? [], binding, agent.ctx.tools.definitions(agent))
    );
    if (
      !shortlist.every(
        (item) =>
          'tool' in item ||
          entries.some(
            (entry) =>
              item.id === entry.id &&
              item.kind === entry.kind &&
              item.name === entry.name &&
              item.description === entry.description
          )
      )
    )
      throw new Error('decision_visibility_changed');
  };
  const index = await service.select(
    {
      ...common,
      purpose: 'capabilities',
      candidates: shortlist.map((item) =>
        [
          'tool' in item ? 'tool' : item.kind,
          item.name.slice(0, 140),
          item.description.slice(0, 240)
        ].join(' ')
      ),
      validate
    },
    source
  );
  if (index === undefined) return;
  const preferred = shortlist[index]!;
  if (!('tool' in preferred)) return preferred;
  const position = result.tools.findIndex((tool) => tool.name === preferred.name);
  if (position > 0) result.tools.unshift(...result.tools.splice(position, 1));
  return;
}
