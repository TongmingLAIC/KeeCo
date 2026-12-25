import type { Context } from '@keeco/cordis';
import type { KernelPorts } from '@keeco/harness/kernel';
import {
  createCompositionPlugin as createPlugin,
  openComposition as open,
  type CompositionEntry,
  type CompositionRevision,
  type PluginRegistration,
  type ReleaseContract
} from '@keeco/plugin-platform/composition/portable';
import { hostBundles } from './host-bundles.generated.js';

export type {
  Composition,
  PluginRegistration,
  SessionPluginDescription
} from '@keeco/plugin-platform/composition/portable';

/** The contracts this release ships. The kernel composition knows none of them. */
export const shippedContracts: readonly ReleaseContract[] = Object.values(hostBundles);

export const openComposition = (
  ctx: Context,
  source: readonly CompositionEntry[],
  bundles: readonly ReleaseContract[] = shippedContracts,
  ports?: KernelPorts
) => open(ctx, source, bundles, ports);

export const createCompositionPlugin = (
  revision: CompositionRevision,
  registrations: readonly PluginRegistration[],
  ports?: KernelPorts
) => createPlugin(revision, registrations, shippedContracts, ports);
