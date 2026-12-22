import { catalogDiscoveryTools } from '@keeco/contracts';
import { sessionHumanInputTool } from '@keeco/plugins/sessions';
import { meetingSessionOwnedTools } from '@keeco/plugins/meeting/portable';

/** Only these operations derive their authority from membership of this Session. */
export const SESSION_CONVERSATION_TOOLS: ReadonlySet<string> = new Set([
  'tools.load',
  sessionHumanInputTool.id,
  ...catalogDiscoveryTools,
  'catalog.result',
  'agent.plan',
  'agent.finish',
  'agent.result',
  'session.evidence.read',
  'session.delegate',
  'session.surface.publish',
  'genui.catalog',
  'genui.publish',
  'session.prompt',
  'intent.suggest',
  'session.resource.link',
  'session.title'
]);

// These entry points resolve a sealed target or an already-filtered catalog.
// Their resource checks and operation confirmations still run at use.
export const SESSION_RESOURCE_TOOLS: ReadonlySet<string> = new Set([
  'catalog.consult',
  'skill.read',
  'skill.list_installed'
]);

/** Approval waivers do not themselves grant access to a resource. */
export const SESSION_INTERNAL_TOOLS: ReadonlySet<string> = new Set([
  ...SESSION_CONVERSATION_TOOLS,
  'office.capabilities',
  ...meetingSessionOwnedTools
]);

/** Exact read-only Office schema discovery; no document resource is accessed. */
export function isOfficeMetadataDiscovery(
  capability: string,
  args?: Record<string, unknown>
): boolean {
  return (
    capability === 'office.capabilities' ||
    (capability === 'office.use' && args?.['operation'] === 'capabilities')
  );
}
