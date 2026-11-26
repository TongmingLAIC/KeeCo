import type { RepositoryHostingProtocol } from './protocol.js';
import { ConnectorInvokeError } from '@keeco/connections';
import { EgressError } from '@keeco/connections';
import { ConnectionInvokeError } from '@keeco/connections';
import type { ConnectorDefinition } from '@keeco/connections';
import { invokeRepositoryReview, repositoryReviewOperations } from './repository-reviews.js';
import {
  invokeRepositoryRead,
  repositoryReadOperations,
  repositoryStatusError
} from './repository-protocol.js';

/** Repository HTTP protocols receive only the gateway's bounded fetch capability. */
export function createRepositoryReadConnector(
  protocol: RepositoryHostingProtocol
): ConnectorDefinition {
  const provider = protocol.id;
  const endpoint = protocol;
  return {
    id: `${provider}-repository`,
    provider,
    version: '2.0.0',
    operations: [...repositoryReadOperations, ...repositoryReviewOperations].map((operation) => ({
      id: operation.id,
      title: operation.title,
      version: '2.0.0',
      effect: 'none',
      requiredScopes: [...protocol.readScopes],
      dataClasses: ['personal-read'],
      resourceType: `${provider}.repository`,
      inputSchema: operation.inputSchema as Record<string, unknown>,
      timeoutMs: 30_000
    })),
    async invoke(operation, input, exec) {
      exec.signal.throwIfAborted();
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new ConnectorInvokeError('repository_invalid_input', '仓库请求参数不合法。');
      const invoke = repositoryReviewOperations.some((entry) => entry.id === operation)
        ? invokeRepositoryReview
        : invokeRepositoryRead;
      return invoke(protocol, operation, input as Record<string, unknown>, async (path) => {
        exec.signal.throwIfAborted();
        let response: Response;
        try {
          response = await exec.fetch(`${endpoint.origin}${endpoint.prefix}${path}`, {
            method: 'GET',
            signal: exec.signal,
            headers: protocol.headers
          });
        } catch (error) {
          exec.signal.throwIfAborted();
          if (error instanceof EgressError || error instanceof ConnectionInvokeError) throw error;
          throw new ConnectorInvokeError(
            'repository_unavailable',
            '无法连接仓库服务，请检查网络后重试。'
          );
        }
        exec.signal.throwIfAborted();
        const headers = Object.fromEntries(response.headers);
        if (response.status !== 200) throw repositoryStatusError(response.status, headers);
        let json: unknown;
        try {
          json = await response.json();
        } catch {
          exec.signal.throwIfAborted();
          throw new ConnectorInvokeError(
            'repository_invalid_response',
            '仓库服务返回了无法识别的数据。'
          );
        }
        exec.signal.throwIfAborted();
        return { json, headers };
      });
    }
  };
}
