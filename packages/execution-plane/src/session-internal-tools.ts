import { sessionPolicyFor } from '@keeco/plugins/composition/session-policy';

export {
  sessionConversationTools as SESSION_CONVERSATION_TOOLS,
  sessionResourceTools as SESSION_RESOURCE_TOOLS,
  sessionInternalTools as SESSION_INTERNAL_TOOLS
} from '@keeco/plugins/composition/session-policy';

export function isMetadataDiscovery(capability: string, args: Record<string, unknown> = {}) {
  return sessionPolicyFor(capability)?.classify?.(capability, args) === 'metadata';
}
