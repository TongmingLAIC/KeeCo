import type { AgentContextContributor, AgentReferenceRequest } from '@keeco/agent-context';
import { ReferenceMaterialChangedError } from '@keeco/agent-runtime/portable';
import type { MemoryMaterial } from '@keeco/memory/portable';
import { shippedSkillContexts } from './skill-contexts.generated.js';

export type PreviousEntry = Pick<MemoryMaterial['source'], 'id' | 'revision' | 'digest'>;
type Pin = { id: string; version: string };
export interface RecallSignals {
  prompt: string;
  previous: readonly PreviousEntry[];
  skillEntries?: readonly string[];
  priorSkillReferences?: readonly { source: string; pins: readonly Pin[] }[];
  lastReply?: string;
  office?: readonly {
    format: string;
    intent: string;
    comparisonRole?: string;
    annotated?: boolean;
  }[];
  feedback?: 'positive' | 'negative';
}

export interface SkillContext {
  pins(content: string): readonly Pin[];
  select(
    candidates: readonly MemoryMaterial[],
    signals: RecallSignals,
    pins: readonly Pin[]
  ): { selected: readonly MemoryMaterial[]; reference: string | null };
  sceneScore?(instruction: string): (scene: string) => number;
}

export interface SkillContextRegistration {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
  load(): Promise<SkillContext>;
}

export const hasSkillContext = (entries: readonly string[]) =>
  shippedSkillContexts.some(({ digest }) => entries.includes(digest));

async function loadContext(registration: SkillContextRegistration) {
  try {
    return await registration.load();
  } catch (error) {
    // A retained skill can outlive an optional module. Never mask execution or access errors.
    if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND') return;
    throw error;
  }
}

export async function memorySkillContinuity(
  entries: readonly string[],
  references: readonly { id: string; version: string; content?: string | null }[]
) {
  const priorSkillReferences = [];
  for (const registration of shippedSkillContexts) {
    if (!entries.includes(registration.digest)) continue;
    const ref = references.find(
      (r) => r.id === registration.id && r.version === registration.version
    );
    if (!ref?.content) continue;
    const context = await loadContext(registration);
    if (!context) continue;
    const pins = context.pins(ref.content);
    if (pins.length) priorSkillReferences.push({ source: registration.id, pins });
  }
  if (priorSkillReferences.length) return { priorSkillReferences };
}

export async function activeSkillContexts(signals: RecallSignals) {
  const active = [];
  for (const registration of shippedSkillContexts) {
    if (!signals.skillEntries?.includes(registration.digest)) continue;
    const context = await loadContext(registration);
    if (!context) continue;
    const { id } = registration;
    const pins = signals.priorSkillReferences?.find((ref) => ref.source === id)?.pins ?? [];
    active.push({ id, context, pins });
  }
  return active;
}

export function skillContextContributors(
  recall: (request: AgentReferenceRequest) => Promise<{ references: ReadonlyMap<string, string> }>
): AgentContextContributor[] {
  return shippedSkillContexts.map(({ id, version }) => {
    const read = async (request: AgentReferenceRequest) => {
      const { references } = await recall(request);
      request.signal?.throwIfAborted();
      return references.get(id) ?? null;
    };
    return {
      id,
      version,
      order: -95,
      omitOnRetrievalTimeout: true,
      contribute: read,
      async validate(request, content) {
        if (((await read(request)) ?? '') !== content)
          throw new ReferenceMaterialChangedError(id, 'skill_reference_changed');
      }
    };
  });
}
