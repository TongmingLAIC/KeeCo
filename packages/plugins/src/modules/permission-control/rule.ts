import { toolClass } from './classification.js';

type SideEffect = 'none' | 'idempotent' | 'external-unknown';

/**
 * A level arrives as whatever string the host carries. One this plugin does not know asks
 * for everything; no level at all means the plugin's own default.
 */
export function modeRequiresToolApproval(
  mode: string | undefined,
  sideEffect: SideEffect,
  tool?: string
) {
  switch (mode ?? 'on_demand') {
    case 'full_access':
      return false;
    case 'on_risk':
    case 'on_demand': {
      const changes = toolClass(tool, sideEffect);
      return changes !== 'observe' && changes !== 'session';
    }
    default:
      return true;
  }
}

/** The plugin's rule over host-resolved facts. Only the live service performs a review. */
export function toolPermissionRule(input: {
  mode: string | undefined;
  sideEffect: SideEffect;
  tool?: string | undefined;
  authority?: 'granted' | 'missing' | 'denied';
  mandatory?: boolean;
  sessionOwned?: boolean | undefined;
  taskCoversOperation?: boolean | undefined;
}) {
  if (input.authority === 'denied') return 'authority';
  if (input.mandatory) return 'mandatory';
  if (input.authority === 'missing') return 'delegation';
  if (input.sessionOwned) return 'session-owned';
  if (input.mode !== 'always_ask' && input.taskCoversOperation) return 'task-grant';
  if (!modeRequiresToolApproval(input.mode, input.sideEffect, input.tool)) return 'allow';
  return input.mode === 'on_risk' ? 'review' : 'ask';
}

/** When a review is unavailable its decision stays with the user. */
export function permissionDisposition(
  rule: ReturnType<typeof toolPermissionRule>,
  review?: 'allow' | 'ask' | 'deny'
): 'allow' | 'ask' | 'deny' {
  switch (rule) {
    case 'authority':
      return 'deny';
    case 'mandatory':
    case 'delegation':
    case 'ask':
      return 'ask';
    case 'review':
      return review ?? 'ask';
    default:
      return 'allow';
  }
}
