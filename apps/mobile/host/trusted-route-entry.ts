export {
  trustedRouteEntry,
  refused,
  type TrustedRouteMount
} from '@keeco/plugins/composition/portable';
import type { TrustedLocalOwnerView } from './trusted-entries.js';

export const sameTrustedOwner = (
  initial: TrustedLocalOwnerView,
  current: TrustedLocalOwnerView | null
) =>
  current?.ownerId === initial.ownerId &&
  current.deviceId === initial.deviceId &&
  current.scope.tenantId === initial.scope.tenantId &&
  current.scope.userId === initial.scope.userId;
