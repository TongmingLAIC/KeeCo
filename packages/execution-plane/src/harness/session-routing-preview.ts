import {
  createCapabilityIndex,
  type CapabilityDocument,
  type CapabilityIndex,
  type CapabilityRouteConfig,
  type SessionTaskMode
} from '@keeco/contracts';
import { isBindingIntact, type ExecutionBinding } from '@keeco/agent-runtime/portable';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { taskModeAllowsTool } from './task-mode.js';
import { discoverContinuedTools, NativeToolVisibility } from './tool-visibility.js';

// Only the index is reusable. The current discovery decision must precede every lookup.
const previews = new WeakMap<ExecutionBinding, { signature: string; index: CapabilityIndex }>();

/** A host-only comparison. Neither historical names nor declaration metadata grant visibility. */
export async function previewSessionRouting(input: {
  binding: ExecutionBinding;
  runId: string;
  mode?: SessionTaskMode;
  lookup: (name: string) => ToolDefinition | undefined;
  operations: readonly Pick<
    CapabilityDocument,
    'name' | 'owner' | 'ownerTitles' | 'title' | 'keywords' | 'tags' | 'groups'
  >[];
  recent: readonly string[];
  query: string;
  config: Omit<CapabilityRouteConfig, 'recent' | 'preset'>;
  signal?: AbortSignal;
}) {
  const { binding, runId, lookup, signal, mode } = input;
  signal?.throwIfAborted();
  const discovery = lookup('tools.load');
  if (
    !isBindingIntact(binding) ||
    discovery?.executionPin?.capability !== 'tools.load' ||
    !binding.tools.some((tool) => tool.capability === 'tools.load')
  )
    return;
  const digest = binding.closureDigest;
  const core = new NativeToolVisibility();
  const candidates = input.operations.flatMap((operation) => {
    const { name } = operation;
    const tool = lookup(name);
    if (!tool || tool.name !== name || core.loaded(name) || !taskModeAllowsTool(mode, tool))
      return [];
    return [{ name, tool, operation }];
  });
  const allowed = await discoverContinuedTools(
    candidates.map((c) => c.name),
    binding,
    runId,
    lookup,
    signal
  );
  signal?.throwIfAborted();
  if (
    !isBindingIntact(binding) ||
    binding.closureDigest !== digest ||
    lookup('tools.load') !== discovery
  )
    return;
  const documents = candidates.flatMap(({ name, tool, operation }) => {
    if (
      !allowed.has(name) ||
      lookup(name) !== tool ||
      tool.name !== name ||
      operation.name !== name ||
      !taskModeAllowsTool(mode, tool)
    )
      return [];
    const { owner, ownerTitles, title, keywords, tags, groups } = operation;
    return [
      {
        name,
        owner,
        description: tool.description,
        parameters: tool.parameters,
        ...(ownerTitles && { ownerTitles }),
        ...(title && { title }),
        ...(keywords && { keywords }),
        ...(tags && { tags }),
        ...(groups && { groups })
      }
    ];
  });
  const signature = JSON.stringify([runId, digest, documents]);
  let preview = previews.get(binding);
  if (preview?.signature !== signature) {
    preview = { signature, index: createCapabilityIndex(documents) };
    previews.set(binding, preview);
  }
  return preview.index.route(input.query, {
    ...input.config,
    preset: binding.sessionPreset?.initialTools ?? [],
    recent: input.recent
  });
}
