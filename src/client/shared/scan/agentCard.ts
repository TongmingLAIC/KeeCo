import { agentCardPath, readAgentCardLink } from '@keeco/contracts';
import { z } from 'zod';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { apiRequest } from '../api/client';

const cardSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  supportedInterfaces: z.array(
    z.object({
      protocolVersion: z.string(),
      protocolBinding: z.string(),
      url: z.string()
    })
  )
});

export async function loadAgentCard(agentId: string, signal: AbortSignal) {
  const path = agentCardPath(agentId);
  const response = await fetch(path, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal
  });
  if (!response.ok) throw new Error('card_unavailable');
  const card = cardSchema.parse(await response.json());
  const endpoint = card.supportedInterfaces.find(
    (entry) => entry.protocolVersion === '1.0' && entry.protocolBinding === 'JSONRPC'
  );
  if (!endpoint) throw new Error('card_interface_unavailable');
  const origin = new URL(endpoint.url).origin;
  const link = origin + path;
  if (!readAgentCardLink(link) || endpoint.url !== origin + '/a2a/' + agentId + '/jsonrpc')
    throw new Error('invalid_endpoint');
  return { name: card.name, description: card.description, link, origin };
}

export async function invokeAgentCard(agentId: string, prompt: string, messageId: string) {
  agentCardPath(agentId);
  const response = await apiRequest('/a2a/' + agentId + '/jsonrpc', {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    inheritTenantScope: false,
    signal: AbortSignal.timeout(45000),
    headers: { 'A2A-Version': '1.0' },
    body: {
      jsonrpc: '2.0',
      id: messageId,
      method: 'SendMessage',
      params: {
        metadata: { 'keeco.openSession': true },
        message: { role: 'ROLE_USER', messageId, parts: [{ text: prompt }] },
        configuration: { returnImmediately: true }
      }
    }
  });
  const envelope = z
    .object({
      id: z.literal(messageId),
      result: z.object({
        task: z.object({
          metadata: z.object({ 'keeco.sessionId': entityIdSchema })
        })
      })
    })
    .parse(response);
  return envelope.result.task.metadata['keeco.sessionId'];
}
