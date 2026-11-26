/** Isolated connection-protocol fixture. This generic adapter is not shipped or mounted by KeeCo. */
import type { Plugin } from '@keeco/cordis';
import {
  createPublicHttpsTransport,
  type ConnectorDefinition,
  httpServiceAudience,
  type HttpRequestConnectorOptions,
  type ProviderDefinition
} from '@keeco/connections';

/**
 * `@keeco/plugins/http-request`（§12）。
 * 用户自带 HTTPS 服务的第一方连接器：来源不是静态目录而是每条连接
 * 自己的 audience，由统一出站网关逐次核验；连接器只持有受限 fetch。
 */
export function httpRequestProviderDefinition(
  options: HttpRequestConnectorOptions = {}
): ProviderDefinition {
  return {
    id: 'http-request',
    title: 'HTTP 服务',
    appTypes: ['personal'],
    clientTypes: ['public'],
    applicationRequired: false,
    secretInput: {
      fields: [
        { name: 'audience', label: '服务地址', secret: false },
        { name: 'token', label: '访问令牌', secret: true }
      ]
    },
    authMethods: ['secret-input'],
    scopes: {
      'http.request': { title: '访问指定服务', dataClasses: ['external-write'] }
    },
    endpoints: {
      // audience 是逐连接事实，由 connectionOrigins 与最终授权快照共同核验。
      origins: []
    },
    transport: createPublicHttpsTransport(options),
    redirectPolicy: 'manual',
    hooks: {
      connectionLabel(credential) {
        const audience = (credential as { audience?: unknown })?.audience;
        if (typeof audience !== 'string') throw new Error('invalid_http_audience');
        return httpServiceAudience(audience);
      },
      connectionOrigins(credential) {
        if (!credential || typeof credential !== 'object')
          throw new Error('invalid_http_credential');
        const value = credential as Record<string, unknown>;
        if (
          value['kind'] !== 'bearer' ||
          typeof value['token'] !== 'string' ||
          !value['token'] ||
          typeof value['audience'] !== 'string'
        )
          throw new Error('invalid_http_credential');
        return [httpServiceAudience(value['audience'])];
      },
      buildCredential(credential) {
        const token =
          (typeof credential['token'] === 'string' && credential['token']) ||
          (typeof credential['accessToken'] === 'string' && credential['accessToken']) ||
          '';
        const audience = typeof credential['audience'] === 'string' ? credential['audience'] : '';
        if (token.length < 8 || !audience) throw new Error('HTTP 服务连接缺少令牌或服务地址');
        return { kind: 'bearer', token, audience: httpServiceAudience(audience) };
      }
    }
  };
}

/** Native operations use the unified credential/authorization/audit boundary. */
export function httpRequestConnectorDefinition(
  options: HttpRequestConnectorOptions = {}
): ConnectorDefinition {
  return {
    id: 'http-request',
    provider: 'http-request',
    version: '2.0.0',
    operations: (['get', 'post'] as const).map((method) => ({
      id: method,
      title: method === 'get' ? '读取服务数据' : '向服务提交数据',
      description:
        method === 'get'
          ? '使用用户配置的服务地址和访问令牌，通过 GET 读取该服务的数据。适用于需要 Bearer 认证的自定义 API；公开网页、新闻和行情查询请使用网页搜索或浏览器，无需为此连接本服务。'
          : '使用用户配置的服务地址和访问令牌，通过 POST 向该服务提交数据。适用于需要 Bearer 认证的自定义 API；执行前确认用户要求的写入内容。',
      version: '2.0.0',
      effect: method === 'get' ? 'none' : 'external-unknown',
      requiredScopes: ['http.request'],
      dataClasses: method === 'get' ? ['personal-read'] : ['external-write'],
      resourceType: 'http.service',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', maxLength: 2048 },
          ...(method === 'post' ? { body: { type: 'object' } } : {})
        },
        required: ['url'],
        additionalProperties: false
      },
      timeoutMs: options.timeoutMs ?? 20_000
    })),
    async invoke(operation, input, exec) {
      if (operation !== 'get' && operation !== 'post') throw new Error('unknown_http_operation');
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('invalid_http_input');
      const args = input as Record<string, unknown>;
      if (typeof args['url'] !== 'string') throw new Error('invalid_http_url');
      httpServiceAudience(args['url']);
      const response = await exec.fetch(args['url'], {
        method: operation.toUpperCase(),
        signal: exec.signal,
        headers: {
          ...options.protocolHeaders,
          ...(operation === 'post' ? { 'content-type': 'application/json' } : {})
        },
        ...(operation === 'post' ? { body: JSON.stringify(args['body'] ?? {}) } : {})
      });
      const text = await response.text();
      const headers = Object.fromEntries(response.headers);
      if (response.headers.get('content-type')?.includes('json')) {
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* Invalid JSON remains an explicit null payload. */
        }
        return { status: response.status, headers, json };
      }
      return { status: response.status, headers, text: text.slice(0, 8192) };
    }
  };
}

export function createHttpRequestProviderPlugin(
  options: HttpRequestConnectorOptions = {}
): Plugin.Object {
  return {
    name: '@keeco/plugins/http-request',
    inject: ['connections'],
    apply(ctx) {
      ctx.connections.provider(httpRequestProviderDefinition(options));
      ctx.connections.connector(httpRequestConnectorDefinition(options));
    }
  };
}
