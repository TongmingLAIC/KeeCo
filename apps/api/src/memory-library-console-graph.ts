import { RouteError } from '@keeco/contracts/host-route';
import {
  libraryGraphSchema,
  type LibraryContent
} from '@keeco/plugins/composition/libraries/memory-library-content';
import { DEFAULT_MCP_LIMITS, McpPinnedHttp } from '@keeco/protocol-mcp';
import { z } from 'zod';

interface ConsoleGraphTarget {
  endpoint: string;
  profile: string;
  addresses: readonly string[];
  allowPrivateNetwork: boolean;
}

function unavailable() {
  return new RouteError(
    409,
    'console_graph_unavailable',
    '无法从控制台读取全图，请重试或在连接设置中更换令牌。'
  );
}

function graphQuery(profile: string) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(profile) || profile === '.' || profile === '..')
    throw unavailable();
  return new URLSearchParams({ full: '1', workspace: profile }).toString();
}

const platformOrigin = 'https://keeco.tlaic.ac.cn';
const enterpriseGraphPath = (profile: string) =>
  '/linkeemem-admin/api/workspaces/' + encodeURIComponent(profile) + '/view/graph';

export function memoryConsoleGraphEndpoint(mcpSourceUrl: string, profile: string) {
  const url = new URL(mcpSourceUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw unavailable();
  const query = graphQuery(profile);
  if (url.href === platformOrigin + '/mcp/linkeemem-enterprise') {
    url.pathname = enterpriseGraphPath(profile);
    url.search = 'full=1';
    return url.href;
  }
  if (url.href === platformOrigin + '/mcp/linkeemem') url.pathname = '/linkeemem/admin/graph';
  else if (/\/mcp\/?$/.test(url.pathname))
    url.pathname = url.pathname.replace(/\/mcp\/?$/, '/admin/graph');
  else throw unavailable();
  url.search = query;
  return url.href;
}

const consoleGraph = z.object({
  workspace: z.string(),
  nodes: libraryGraphSchema.shape.nodes,
  edges: libraryGraphSchema.shape.edges,
  nodeTypes: libraryGraphSchema.shape.node_types,
  relations: libraryGraphSchema.shape.relations,
  graph: libraryGraphSchema.shape.graph.unwrap()
});

export async function fetchConsoleGraph(
  target: ConsoleGraphTarget,
  currentBearer: () => Promise<string>,
  signal?: AbortSignal
): Promise<Extract<LibraryContent, { view: 'graph' }>> {
  const endpoint = new URL(target.endpoint);
  const query = graphQuery(target.profile);
  const engine = endpoint.pathname.endsWith('/admin/graph') && endpoint.search === '?' + query;
  const enterprise =
    endpoint.href === platformOrigin + enterpriseGraphPath(target.profile) + '?full=1';
  if ((!engine && !enterprise) || endpoint.username || endpoint.password || endpoint.hash)
    throw unavailable();
  const deadline = AbortSignal.timeout(10_000);
  const transport = new McpPinnedHttp(
    {
      kind: 'http',
      url: endpoint.href,
      addresses: target.addresses,
      allowPrivateNetwork: target.allowPrivateNetwork
    },
    DEFAULT_MCP_LIMITS,
    async () => {
      const bearer = await currentBearer();
      if (!bearer || /\s/.test(bearer)) throw unavailable();
      return { Authorization: 'Bearer ' + bearer };
    },
    signal ? AbortSignal.any([deadline, signal]) : deadline
  );
  try {
    const response = await transport.fetch(endpoint.href, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) throw unavailable();
    const { workspace, nodes, edges, nodeTypes, relations, graph } = consoleGraph.parse(
      await response.json()
    );
    const ids = new Set(graph.nodes.map((node) => node.id));
    if (
      workspace !== target.profile ||
      ids.size !== graph.nodes.length ||
      ids.has('') ||
      nodes < ids.size ||
      edges < graph.edges.length ||
      graph.edges.some((edge) => !ids.has(edge.source) || !ids.has(edge.target))
    )
      throw unavailable();
    return {
      view: 'graph',
      nodes,
      edges,
      node_types: nodeTypes,
      relations,
      graph: {
        ...graph,
        truncated: graph.truncated || ids.size !== nodes || graph.edges.length !== edges
      }
    };
  } catch (error) {
    if (error instanceof RouteError) throw error;
    throw unavailable();
  } finally {
    await transport.close();
  }
}
