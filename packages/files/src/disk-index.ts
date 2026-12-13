export interface DiskEntry {
  path: string;
  identity: string;
  folder: boolean;
  sizeBytes: number;
  updatedAt: string;
  mediaType: string;
}

export interface IndexedDiskEntry extends DiskEntry {
  localOnly?: true;
}

export type ReconcileDiskEntries = (
  entries: DiskEntry[],
  working: { key: string; path: string; identity?: string | undefined }[],
  workingStatements: (bindings: Map<string, DiskEntry>) => SqliteDriverStatement[]
) => Promise<void>;

interface Binding {
  path: string;
  identity?: string | undefined;
  folder: boolean;
}

export function matchDiskEntries(entries: DiskEntry[], known: Map<string, Binding>) {
  const available = new Map(entries.map((entry) => [entry.path, entry]));
  const matches = new Map<string, DiskEntry>();
  const take = (id: string, entry: DiskEntry) => {
    available.delete(entry.path);
    matches.set(id, entry);
  };
  for (const [id, binding] of known) {
    const entry = available.get(binding.path);
    if (entry?.folder === binding.folder && entry.identity === binding.identity) take(id, entry);
  }

  const byIdentity = new Map<string, DiskEntry[]>();
  for (const entry of available.values()) {
    if (!entry.identity) continue;
    const group = byIdentity.get(entry.identity) ?? [];
    group.push(entry);
    byIdentity.set(entry.identity, group);
  }
  const claims = new Map<string, number>();
  for (const [id, binding] of known) {
    if (matches.has(id) || !binding.identity) continue;
    claims.set(binding.identity, (claims.get(binding.identity) ?? 0) + 1);
  }
  for (const [id, binding] of known) {
    if (matches.has(id) || !binding.identity || claims.get(binding.identity) !== 1) continue;
    const group = byIdentity.get(binding.identity);
    const entry = group?.length === 1 ? group[0] : undefined;
    if (entry?.folder === binding.folder) take(id, entry);
  }

  // Editors may save by replacing the inode at the original path.
  for (const [id, binding] of known) {
    if (matches.has(id)) continue;
    const entry = available.get(binding.path);
    if (entry?.folder === binding.folder) take(id, entry);
  }
  return { matches, unindexed: available.values() };
}
import type { SqliteDriverStatement } from '@keeco/storage/driver';
