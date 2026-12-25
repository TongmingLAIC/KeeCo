import {
  prepareOwnedPublishedComposition as prepareOwned,
  preparePublishedComposition as prepare
} from '@keeco/plugin-platform/composition';
import { shippedContracts } from './mount.js';

export const preparePublishedComposition = (
  ...[ctx, profile, modules, verify, role, , ports]: Parameters<typeof prepare>
) => prepare(ctx, profile, modules, verify, role, shippedContracts, ports);

export const prepareOwnedPublishedComposition = (options: Parameters<typeof prepareOwned>[0]) =>
  prepareOwned({ ...options, bundles: shippedContracts });
