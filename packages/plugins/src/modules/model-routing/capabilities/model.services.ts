export {
  createModelMediaOperation,
  modelRoutingProjection,
  modelToolContributions,
  requireBoundModelMediaCall
} from '@keeco/plugins/model-routing';
export type { ModelToolOwners } from '@keeco/plugins/model-routing';

import localBundle from '../contributions/personal.bundle.js';
export const modelRoutingPackage = localBundle.value.packageKey;
