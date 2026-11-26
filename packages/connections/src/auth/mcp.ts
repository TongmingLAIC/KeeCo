import type { AuthStep, AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ProviderDefinition
} from '../registry.js';
import { AuthMethodError, requireInputKind } from './common.js';

/**
 * MCP 连接（§4.4）：按已装 MCP 服务器的鉴权材料连接。首版覆盖 API
 * key（头部/查询串）形态；OAuth 形态走 oauth-pkce，不在此重复。
 */
export function createMcpAuthMethod(
  options: { fields?: readonly { name: string; label: string; secret: boolean }[] } = {}
): AuthMethodDefinition {
  const fields = options.fields?.length
    ? options.fields
    : [{ name: 'apiKey', label: 'API Key', secret: true }];
  return {
    id: 'mcp',
    available(
      _provider: ProviderDefinition,
      _app: ProviderAppView | null,
      _host: HostFacts
    ): boolean {
      return true;
    },
    async begin(_attempt: AttemptHandle): Promise<AuthStep> {
      return { kind: 'secret-form', fields: fields.map((field) => ({ ...field })) };
    },
    async continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult> {
      const secrets = requireInputKind(input, 'secrets');
      const credential: Record<string, unknown> = {};
      for (const field of fields) {
        const value = secrets.values[field.name];
        if (typeof value !== 'string' || !value.trim()) {
          throw new AuthMethodError('secret_missing', `缺少 ${field.label}`);
        }
        credential[field.name] = value.trim();
      }
      return {
        kind: 'completed',
        credential,
        grantedScopes: [...attempt.requestedScopes],
        expiresAt: null
      };
    }
  };
}
