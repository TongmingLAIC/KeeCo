import assert from 'node:assert/strict';
import { loopbackPeer } from './mcp-installed/helpers.ts';

export async function createReadyResources(api, name, mcpName) {
  const base = '/api/v1/agents';
  const agent = await api(base, {
    name,
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'local-proofreader', name },
      instructions: { system: '检查文档中的拼写错误。' },
      executionRequirements: {
        deploymentTarget: 'platform',
        networkPolicy: 'isolated',
        sandboxProvider: ''
      },
      graph: { nodes: [], controlEdges: [] },
      triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
    }
  });
  const agentId = agent.id;
  const query = '?agentId=' + agentId;
  const built = await api(base + '/candidates/build' + query, { expectedDraftVersion: 1 });
  const admitted = await api(
    base + '/candidates/admission-decisions' + query + '&candidateId=' + built.candidate.id,
    {}
  );
  assert.equal(admitted.decision.outcome, 'approved');
  const activated = await api(base + '/personal-use-activation', {
    agentId,
    revisionId: admitted.revision.id
  });
  const releaseId = activated.release.id;
  assert(releaseId);

  const peer = await loopbackPeer(mcpName);
  try {
    peer.catalog = [
      {
        name: 'echo',
        description: 'Echo one provided local value.',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value']
        }
      }
    ];
    const server = '/api/v1/standard-plugins';
    assert.equal(new URL(peer.url).hostname, '127.0.0.1');
    const result = await api(server + '/mcp-registrations', {
      mcpServers: { [mcpName]: { type: 'streamableHttp', url: peer.url } },
      idempotencyKey: 'local-registration'
    });
    assert.equal(result.plugins.length, 1);
    const installationId = result.plugins[0].installationId;
    const path = server + '/installations/' + installationId;
    const { installation, revision } = await api(path);
    const network = await api('/api/v1/mcp/endpoint-addresses', { url: peer.url });
    assert.deepEqual(network.data.addresses, ['127.0.0.1']);
    await api('/api/v1/mcp/approvals', {
      installationId,
      componentId: revision.components[0].id,
      packageDigest: revision.digest,
      expectedRevision: null,
      url: peer.url,
      profile: 'auto',
      addresses: network.data.addresses,
      allowPrivateNetwork: network.data.privateNetwork,
      headers: {}
    });
    await api(path + '/enable', { expectedControlVersion: installation.controlVersion });

    return {
      agentId,
      releaseId,
      installationId,
      checkMcp() {
        assert.equal(peer.calls.length, 0);
        assert(peer.lists > 0);
      },
      close: () => peer.close()
    };
  } catch (error) {
    await peer.close();
    throw error;
  }
}
