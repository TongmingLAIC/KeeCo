import type { HostRoute } from '@keeco/contracts/host-route';
import type { IdentityAuthentication } from '@keeco/identity';
import { z } from 'zod';
import { permissionActivity, type CapabilityPermissions } from './capability-permissions-core.js';

export interface PermissionActivityRouteContext {
  readonly permissions: CapabilityPermissions;
  /** The authenticated caller; the request never names an actor. */
  actor(): IdentityAuthentication | Promise<IdentityAuthentication>;
}

const activityQuery = z.object({
  executorKey: z.string().min(1).max(500).default('builtin:assistant'),
  scope: z.literal('all').optional()
});

export const permissionActivityRoute = {
  method: 'GET',
  path: '/api/v1/account/permission-activity',
  operation: 'permission.activity.list' as const,
  async handler(ctx, { query }) {
    const actor = await ctx.actor();
    return permissionActivity(ctx.permissions, actor, activityQuery.parse(query));
  }
} satisfies HostRoute<PermissionActivityRouteContext>;
