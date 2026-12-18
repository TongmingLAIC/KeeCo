import { expect } from 'vitest';
import type { FastifyInstance } from 'fastify';

export async function publishAgentThroughRoot(
  app: FastifyInstance,
  headers: Record<string, string>,
  enterpriseId?: string,
  dependency?: { publicationDigest: string; itemId: string; versionId: string }
) {
  const name = dependency ? 'Native store publication with skill' : 'Native store publication';
  const created = await app.inject({
    method: 'POST',
    url: `/api/v1/agents${enterpriseId ? `?enterpriseId=${enterpriseId}` : ''}`,
    headers,
    payload: {
      name,
      spec: {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: {
          key: dependency ? 'native-store-with-skill' : 'native-store-publication',
          name
        },
        ...(dependency
          ? {
              dependencyRequirements: [
                { id: 'review', kind: 'skill', revisionDigest: dependency.publicationDigest }
              ]
            }
          : {}),
        instructions: { system: 'Data-only publication; no model execution.' },
        executionRequirements: {
          deploymentTarget: 'platform',
          networkPolicy: 'isolated',
          sandboxProvider: ''
        },
        graph: { nodes: [], controlEdges: [] },
        triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
      }
    }
  });
  expect(created.statusCode, created.body).toBe(201);
  const agentId = created.json().id;
  const built = await app.inject({
    method: 'POST',
    url: `/api/v1/agents/candidates/build?agentId=${agentId}${enterpriseId ? `&enterpriseId=${enterpriseId}` : ''}`,
    headers,
    payload: { expectedDraftVersion: 1 }
  });
  expect(built.statusCode, built.body).toBe(201);
  const admitted = await app.inject({
    method: 'POST',
    url: `/api/v1/agents/candidates/admission-decisions?agentId=${agentId}&candidateId=${built.json().candidate.id}${enterpriseId ? `&enterpriseId=${enterpriseId}` : ''}`,
    headers,
    payload: {}
  });
  expect(admitted.statusCode, admitted.body).toBe(201);
  expect(admitted.json().decision.outcome).toBe('approved');
  const url = `/api/v1/agents/releases?agentId=${agentId}${enterpriseId ? `&enterpriseId=${enterpriseId}` : ''}`;
  const payload = {
    revisionId: admitted.json().revision.id,
    channel: 'stable',
    ...(dependency
      ? {
          dependencyBindings: [
            { dependencyId: 'review', itemId: dependency.itemId, versionId: dependency.versionId }
          ]
        }
      : {}),
    ...(enterpriseId ? { enterpriseId } : {})
  };
  const publish = await app.inject({ method: 'POST', url, headers, payload });
  expect(publish.statusCode, publish.body).toBe(201);
  const receipt = publish.json();
  expect(receipt.store.status).toBe('published');
  expect(receipt.store.item.visibility).toBe('owner');
  expect(receipt.store.item.head.versionId).toBe(receipt.store.version.id);
  const replay = await app.inject({ method: 'POST', url, headers, payload });
  expect(replay.statusCode, replay.body).toBe(200);
  expect(replay.json()).toEqual(receipt);
  const denied = await app.inject({
    method: 'POST',
    url,
    headers: { ...headers, origin: 'http://foreign.invalid' },
    payload
  });
  expect(denied.statusCode, denied.body).toBe(403);
  const managed = await app.inject({
    url: `/api/v1/plugin-resources/management/items/${receipt.store.item.id}${enterpriseId ? `?enterpriseId=${enterpriseId}` : ''}`,
    headers
  });
  expect(managed.statusCode, managed.body).toBe(200);
  return { receipt, url, payload };
}
