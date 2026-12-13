import type { MemoryScopeRef } from '@keeco/contracts';
import {
  memoryMaterialDigest,
  type CoreMemoryPort,
  type MemoryMaterial
} from '@keeco/plugins/memory/portable';

export async function personalMemoryMaterials<Actor>(
  core: Pick<CoreMemoryPort<Actor>, 'document' | 'listPersonalEntries'>,
  actor: Actor,
  scopes: readonly MemoryScopeRef[]
): Promise<MemoryMaterial[]> {
  const scope = scopes.find(({ kind }) => kind === 'personal');
  if (!scope || !(await core.document(actor, scope)).enabled) return [];
  const entries = await core.listPersonalEntries(actor);
  return entries.map((entry) => ({
    source: {
      provider: 'keeco.memory',
      resourceType: 'personal',
      id: entry.id,
      part: 'entry',
      revision: String(entry.revision),
      digest: memoryMaterialDigest(entry.text)
    },
    label: '个人记忆 · ' + entry.kind,
    visibility: 'private',
    form: 'original',
    mediaType: 'text/plain',
    text: entry.text
  }));
}

export function ownsCurrentMemoryEntry(item: MemoryMaterial, entries: readonly MemoryMaterial[]) {
  const { source, visibility } = item;
  return (
    source.provider === 'keeco.memory' &&
    source.resourceType === 'personal' &&
    source.part === 'entry' &&
    visibility === 'private' &&
    entries.some(
      ({ source: current }) =>
        current.id === source.id &&
        current.revision === source.revision &&
        current.digest === source.digest
    )
  );
}
