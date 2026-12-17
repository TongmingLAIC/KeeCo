import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerMemoryLibraryContent } from '../apps/api/src/memory-library-content.js';
import type { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';
import { McpBoundaryError } from '@keeco/protocol-mcp';

const actor = { subjectKind: 'user' as const, tenantId: 'tenant', subjectId: 'owner' };
const entities = [
  { id: 'A', label: 'Alpha', type: 'Team' },
  { id: 'B', label: 'Beta', type: 'Team' }
];

function setup(revoked: boolean) {
  const server = Fastify();
  const close = vi.fn(async () => {});
  const names: string[] = [];
  const call = async (
    _ctx: unknown,
    _component: string,
    name: string,
    args: Record<string, unknown>
  ) => {
    names.push(name);
    if (revoked && name === 'operation_close') throw new McpBoundaryError('binding_revoked');
    let result: unknown = {};
    if (name === 'operation_begin') result = { operation_id: 'operation', profile: 'space' };
    if (name === 'graph_schema')
      result = { nodes: 2, edges: 1, node_types: { Team: 2 }, relations: { links: 1 } };
    if (name === 'graph_search_entities')
      result = { entities: args.query === 'B' ? [entities[1]] : [entities[0]] };
    if (name === 'graph_neighbors')
      result = {
        entity: args.entity,
        truncated: false,
        edges: [{ source: 'A', target: 'B', relation: 'links', weight: 1 }]
      };
    return { record: { state: 'succeeded', result: { structuredContent: result } } };
  };
  const session = {
    workspaceId: 'space',
    owner: { availableComponents: async () => [], createCallScope: () => ({ call, close }) },
    service: {
      inspect: async () => ({
        installation: { scopeKind: 'user', scopeId: 'owner', controlVersion: 1 },
        revision: {
          packageKey: 'linkeemem',
          digest: 'package',
          components: [{ id: 'mcp:linkeemem', kind: 'mcp-server' }]
        }
      })
    },
    compose: async () => [
      {
        operations: [
          'operation_begin',
          'operation_close',
          'graph_schema',
          'graph_search_entities',
          'graph_neighbors'
        ]
      }
    ]
  } as unknown as StandardMcpSession;
  registerMemoryLibraryContent(
    server,
    session,
    () => actor,
    'trusted-local',
    async () => 'unused'
  );
  return { server, close, names };
}

it.each([false, true])(
  'streams the complete topology and fences the final frame (revoked=%s)',
  async (revoked) => {
    const { server, close, names } = setup(revoked);
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/mcp-registrations/library/library-content',
        headers: { accept: 'application/x-ndjson' },
        payload: { view: 'graph', complete: true }
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/x-ndjson');
      const frames = response.body
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(
        frames.some(
          (frame) =>
            frame.preview?.graph.nodes.length === 2 && frame.preview?.graph.edges.length === 1
        )
      ).toBe(true);
      if (revoked) {
        expect(frames.at(-1)).toEqual({ error: { status: 409, code: 'library_unavailable' } });
        expect(frames.some((frame) => 'result' in frame)).toBe(false);
      } else {
        expect(frames.at(-1).result.graph).toMatchObject({ truncated: false, nodes: entities });
      }
      expect(names.filter((name) => name === 'operation_begin')).toHaveLength(1);
      expect(names.at(-1)).toBe('operation_close');
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  }
);
