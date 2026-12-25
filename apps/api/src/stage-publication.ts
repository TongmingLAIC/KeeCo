import { webCompositionPatches } from './web-composition-patches.js';
import type { ArtifactService } from '@keeco/artifacts';
import type { AppConfig } from '@keeco/config';
import {
  apiBundle,
  compositionArtifactVerifier,
  cordisHost,
  lockProfile,
  platformBundle,
  resolveProfile,
  workerCapabilityBundle,
  type CompositionPublicationStore,
  type LockedProfile
} from '@keeco/plugins';
import { trustedApiClosureFor } from './trusted-api-code.js';

/** Retain exact first-party deployment bytes so both process roles can prepare one release. */
export async function stageFirstPartyApiPublication(options: {
  config: AppConfig;
  artifacts: ArtifactService;
  publications: CompositionPublicationStore;
  createdBy: string;
}): Promise<LockedProfile> {
  // The capability bundle restates rows the platform bundle already pins
  // (agent-context); identical ids across bundles are one row, not a dup.
  const seenBundleIds = new Set(
    [...platformBundle.entries, ...apiBundle.entries].map((row) => row.id)
  );
  const capabilityRows = workerCapabilityBundle.entries.filter((row) => !seenBundleIds.has(row.id));
  const workerCapabilityClosure = { ...workerCapabilityBundle, entries: capabilityRows };
  const profile = resolveProfile(
    [platformBundle, apiBundle, workerCapabilityClosure],
    cordisHost,
    webCompositionPatches(options.config)
  );
  const monitor = profile.entries.find((entry) => entry.id === 'keeco-monitor');
  if (!monitor || monitor.disabled)
    throw new Error('Published Worker requires the trusted Monitor entry');
  // B01 consume-refactor: the Worker role mounts the rows whose single
  // instance the owner composition owns — Monitor plus the five
  // owner-mountable capability rows. The run-core rows (agent-driver,
  // agent-runs) stay assembled inside the unified composeExecutionWorker both
  // roles share, with their code pinned by the closure validation below.
  const ownerMountableIds = new Set([
    monitor.id,
    'keeco-agent-context',
    'keeco-document',
    'keeco-budget',
    'keeco-native-agent-tools',
    'keeco-websearch'
  ]);
  const workerEntryIds = profile.entries
    .filter((entry) => !entry.disabled && ownerMountableIds.has(entry.id))
    .map((entry) => entry.id);
  // Every mountable row must be present in the composition — a deployment
  // patch may explicitly disable one, but an absent row means the profile
  // never carried the worker's execution closure at all.
  const presentIds = new Set(profile.entries.map((entry) => entry.id));
  for (const required of ownerMountableIds) {
    if (required !== monitor.id && !presentIds.has(required))
      throw new Error(
        `Published Worker is missing the owner-mountable execution entry ${required}`
      );
  }
  // A disabled row is an explicit deployment policy, not a closure hole:
  // each capability name must be pinned (enabled) or consciously disabled.
  const pinnedNames = new Set(profile.entries.map((entry) => entry.name));
  const requiredClosure = workerCapabilityBundle.entries
    .filter((row) => !('disabled' in row && row.disabled))
    .map((row) => row.name);
  const missingClosure = requiredClosure.filter((name) => !pinnedNames.has(name));
  if (missingClosure.length)
    throw new Error(
      `Published Worker execution closure is incomplete: ${missingClosure.join(', ')} must be pinned as first-party code`
    );
  // R07.4: stage the FULL first-party closure, not just the entry modules —
  // every transitive `@keeco/*` dependency of every pinned package gets its
  // own retained artifact, so archive recovery never has to complete a
  // first-party edge from the then-current deployment.
  const codes = await trustedApiClosureFor(profile.entries);
  const artifactIds = new Map<string, string>();
  for (const code of codes) {
    if (artifactIds.has(code.digest)) continue;
    const { record } = await options.artifacts.put({
      tenantId: options.config.runtime.tenantId,
      name: `first-party-${code.name.replaceAll('/', '-')}`,
      mediaType: 'application/octet-stream',
      content: await code.readCode(),
      createdBy: options.createdBy,
      idempotencyKey: `first-party-api-code:${code.digest}`,
      expectedDigest: code.digest
    });
    artifactIds.set(code.digest, record.id);
  }
  const locked = lockProfile(
    {
      ...profile,
      deployment: {
        apiEntryIds: profile.entries.filter((entry) => !entry.disabled).map((entry) => entry.id),
        workerEntryIds
      }
    },
    codes.map((code) => ({
      name: code.name,
      version: code.version,
      digest: code.digest,
      tenantId: options.config.runtime.tenantId,
      artifactId: artifactIds.get(code.digest)!
    }))
  );
  const verifyArtifact = compositionArtifactVerifier(options.artifacts);
  for (const pin of locked.artifacts) await verifyArtifact(pin);
  await options.publications.save(locked);
  return locked;
}
