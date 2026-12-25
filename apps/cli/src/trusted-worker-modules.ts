import { agentContextConfigSchema } from '@keeco/agent-context';
import type { AppConfig } from '@keeco/config';
import { monitorPlugin } from '@keeco/monitor';
import { firstPartyCode, type PublishedCodeRecovery } from '@keeco/plugins';
import type { WorkerCapabilityRegistrations } from '@keeco/execution-plane';
import type { WorkerPublishedModule } from './published-worker.js';

import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));

/** Inputs for the full compiled-in Worker module table. */
export interface TrustedWorkerModuleDeps {
  readonly config: AppConfig;
  /** The pre-built owner-mountable capability rows (B01 consume-refactor). */
  readonly capabilityRegistrations: WorkerCapabilityRegistrations;
  /**
   * R07.4: the publication's staged archive. When present, every mounted
   * plugin object and every byte proof comes from the pinned archive —
   * Monitor's plugin included — never from this process's compiled-in
   * modules. Missing or unstageable pins refuse; the current version is
   * never substituted for a pinned one.
   */
  readonly recovery?: PublishedCodeRecovery;
}

/**
 * The full Worker module table: Monitor plus the five owner-mountable
 * capability rows — budget, document, agent-context, websearch, native-tools.
 * Each row's plugin comes from the shared
 * `buildWorkerCapabilityRegistrations` factory (one construction site for
 * both process roles' worker capability plugins), its digest from the SAME
 * `@keeco/plugins` archive implementation the API stager uses, so both roles
 * agree byte-for-byte on every pin. The run-core rows (agent-driver,
 * agent-runs) stay assembled inside `composeExecutionWorker` — the single
 * instance both roles share — with their code pinned in the publication.
 *
 * R07.4: with `recovery`, the digests, versions, byte streams, AND mounted
 * plugin objects are the publication's retained bytes; the local `root` tree
 * is not read at all, so an old release recovers verbatim after the local
 * source has moved on or been removed.
 */
export async function trustedWorkerModules(
  deps: TrustedWorkerModuleDeps
): Promise<readonly WorkerPublishedModule[]> {
  if (deps.recovery) return archivedWorkerModules(deps);
  const modules: WorkerPublishedModule[] = [];
  const push = async (
    name: string,
    plugin: WorkerPublishedModule['plugin'],
    config?: unknown
  ): Promise<void> => {
    const code = await firstPartyCode(root, name);
    modules.push({
      name,
      version: code.version,
      digest: code.digest,
      plugin,
      readCode: async function* () {
        yield code.bytes;
      },
      ...(config !== undefined ? { config } : {})
    });
  };
  await push('@keeco/monitor', monitorPlugin, deps.config.monitor);
  const contextConfig = agentContextConfigSchema.parse(deps.config.runtime.context);
  for (const row of deps.capabilityRegistrations.rows) {
    // The agent-context row carries its validated schema input as row config;
    // the factory-built rows baked their options into the plugin object.
    await push(
      row.name,
      row.plugin,
      row.name === '@keeco/agent-context' ? contextConfig : undefined
    );
  }
  return modules;
}

/** The archive-backed module table: every row is pinned bytes. */
async function archivedWorkerModules(
  deps: TrustedWorkerModuleDeps
): Promise<readonly WorkerPublishedModule[]> {
  const recovery = deps.recovery!;
  const modules: WorkerPublishedModule[] = [];
  const monitorModule = await recovery.importModule('@keeco/monitor');
  const archivedMonitorPlugin = monitorModule.monitorPlugin;
  // Monitor's plugin is a Cordis Plugin.Object definition (the same shape the
  // compiled-in table mounts), not a callable.
  if (archivedMonitorPlugin === null || typeof archivedMonitorPlugin !== 'object')
    throw new Error(
      'Archived package @keeco/monitor does not export monitorPlugin; the pinned bytes cannot mount Monitor'
    );
  const push = async (name: string, plugin: unknown, config?: unknown): Promise<void> => {
    const pin = recovery.pinOf(name);
    if (!pin)
      throw new Error(`Publication does not pin ${name}; the Worker cannot mount it from archive`);
    if (!recovery.isStaged(name))
      throw new Error(`Pinned module ${name} has no staged archive bytes; refusing to mount`);
    modules.push({
      name,
      version: pin.version,
      digest: pin.digest,
      plugin: plugin as WorkerPublishedModule['plugin'],
      readCode: async function* () {
        for await (const chunk of recovery.readCode(name)) yield chunk;
      },
      ...(config !== undefined ? { config } : {})
    });
  };
  await push('@keeco/monitor', archivedMonitorPlugin, deps.config.monitor);
  const contextConfig = agentContextConfigSchema.parse(deps.config.runtime.context);
  for (const row of deps.capabilityRegistrations.rows) {
    // The capability rows' plugins were already constructed from the staged
    // archive's factories (archivedWorkerCapabilitySources in the CLI).
    await push(
      row.name,
      row.plugin,
      row.name === '@keeco/agent-context' ? contextConfig : undefined
    );
  }
  return modules;
}
