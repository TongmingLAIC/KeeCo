import { readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Only generated release roots belong here, never an installation or user-data root. */
export async function reconcilePluginReleases(root, names, checkOnly = false) {
  const current = new Set(names);
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const stale = entries.filter((entry) => !entry.name.startsWith('.') && !current.has(entry.name));
  if (checkOnly && stale.length)
    throw new Error(
      `Stale plugin releases in ${root}: ${stale.map((entry) => entry.name).join(', ')}; run npm run bundles:build`
    );
  for (const entry of stale) await rm(resolve(root, entry.name), { recursive: true, force: true });
}
