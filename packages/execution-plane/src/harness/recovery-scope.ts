import { catalogDiscoveryTools } from '@keeco/contracts';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog/portable';
import { sessionToolRole } from '@keeco/plugins/composition/session-policy';
import type { RunRecord } from '@keeco/agent-runtime';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';

const controls = new Set([
  'tools.load',
  'agent.result',
  'agent.plan',
  'agent.finish',
  'session.evidence.read',
  'session.resource.read'
]);

type Target = Pick<ToolDefinition, 'executionPin'>;
const owner = (capability: string) => builtinCapabilityOwner(capability) ?? capability;

/** Narrow only. A failed operation cannot commission an unrelated provider to
 * locate an attachment or retry a denied action outside its resource boundary. */
export function recoveryScope(
  context: RunRecord['input']['sessionContext'],
  events: readonly SessionEvent[],
  lookup: (name: string) => Target | undefined
) {
  if (!context) return;
  const current = context.sections.findLast(
    (s) => s.role === 'input' && !s.contentParts?.length
  )?.inputId;
  const attached = context.sections.some(
    (s) =>
      s.role === 'input' &&
      (!current || s.inputId === current) &&
      s.contentParts?.some((p) => 'source' in p && p.source?.kind === 'attachment')
  );
  const calls = new Map<string, string>();
  type Pin = NonNullable<Target['executionPin']>;
  let blocked: Pin | undefined;
  const failed = new Map<string, number>();
  const same = (pin: Pin) =>
    pin.capability === blocked?.capability && pin.operation === blocked.operation;
  let boundary = false;
  for (const event of events) {
    if (
      event.type === 'turn/start' ||
      (event.type === 'user/message' && event.data.source.kind === 'user')
    ) {
      blocked = undefined;
      boundary = false;
      calls.clear();
      failed.clear();
    } else if (event.type === 'tool/call') {
      calls.set(event.data.callId, event.data.name);
    } else if (event.type === 'tool/result') {
      const { message, error } = event.data;
      const name = calls.get(message.toolCallId);
      if (!name) continue;
      const pin = lookup(name)?.executionPin;
      if (!pin) continue;
      const { capability } = pin;
      if (!message.isError) {
        failed.delete(name);
        if (!boundary && same(pin)) blocked = undefined;
        continue;
      }
      if (error?.code === 'TOOL_INPUT_CHANGED' || error?.code === 'RECOVERY_SCOPE_RESTRICTED')
        continue;
      const denied =
        !!error?.denialBoundary ||
        error?.name === 'CapabilityPolicyError' ||
        error?.code === 'CAPABILITY_POLICY_DENIED' ||
        error?.code === 'TOOL_APPROVAL_REJECTED';
      if (!denied && (controls.has(capability) || catalogDiscoveryTools.includes(capability)))
        continue;
      const prior = failed.get(name);
      failed.set(name, event.data.step);
      if (denied || attached || (prior !== undefined && prior !== event.data.step)) {
        if (!blocked || (denied && !boundary)) blocked = pin;
        boundary ||= denied;
      }
    }
  }
  if (!blocked) return;
  const group = owner(blocked.capability);
  const related =
    !boundary &&
    blocked.operation === undefined &&
    group !== owner('tools.load') &&
    !controls.has(blocked.capability);
  return (definition: Target | undefined) => {
    const pin = definition?.executionPin;
    if (!pin) return false;
    const role = sessionToolRole(pin.capability);
    return (
      same(pin) ||
      (pin.operation === undefined &&
        ((related && owner(pin.capability) === group) ||
          controls.has(pin.capability) ||
          role === 'attachmentReader' ||
          role === 'humanInput'))
    );
  };
}
