/** Display identities are independent of the model provider's wire roles. */
export type AgentChatRole = 'user' | 'agent';

export function toModelMessageRole(role: AgentChatRole): 'user' | 'assistant' {
  return role === 'agent' ? 'assistant' : 'user';
}

export function fromModelMessageRole(role: 'user' | 'assistant'): AgentChatRole {
  return role === 'assistant' ? 'agent' : 'user';
}
