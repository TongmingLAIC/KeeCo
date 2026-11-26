import type { AuthStep, AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ProviderDefinition
} from '../registry.js';
import { AuthMethodError, requireInputKind, sha256Hex } from './common.js';

export interface SecretFieldDefinition {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
}

/**
 * 秘密表单（§4.4）：PAT / API key 类提供方。字段由提供方包声明；
 * 凭据就是字段值本身，作用域按请求范围记账。
 */
export function createSecretInputAuthMethod(
  options: { fields: readonly SecretFieldDefinition[] } = {
    fields: [{ name: 'token', label: '访问令牌', secret: true }]
  }
): AuthMethodDefinition {
  if (!options.fields.length) throw new Error('secret-input requires at least one field');
  return {
    id: 'secret-input',
    available(
      _provider: ProviderDefinition,
      _app: ProviderAppView | null,
      _host: HostFacts
    ): boolean {
      return true;
    },
    async begin(attempt: AttemptHandle): Promise<AuthStep> {
      return {
        kind: 'secret-form',
        fields: (attempt.provider.secretInput?.fields ?? options.fields).map((field) => ({
          ...field
        }))
      };
    },
    async continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult> {
      const secrets = requireInputKind(input, 'secrets');
      const credential: Record<string, unknown> = {};
      const fields = attempt.provider.secretInput?.fields ?? options.fields;
      for (const field of fields) {
        const value = secrets.values[field.name];
        if (typeof value !== 'string' || !value.trim()) {
          throw new AuthMethodError('secret_missing', `缺少 ${field.label}`);
        }
        credential[field.name] = value.trim();
      }
      // 主体事实留给引擎的降级读取路径（无 userinfo 端点的提供方）：
      // 显式 subject 字段优先；否则按凭据内容取稳定伪名。
      const explicitSubject = credential['subject'];
      const subject =
        typeof explicitSubject === 'string' && explicitSubject
          ? explicitSubject
          : `pat-${sha256Hex(JSON.stringify(credential)).slice(0, 16)}`;
      const labelField = fields.find((field) => !field.secret);
      const label =
        (labelField ? credential[labelField.name] : undefined) ?? attempt.provider.title;
      await attempt.putSecret('subject', subject);
      await attempt.putSecret('label', typeof label === 'string' ? label : attempt.provider.title);
      return {
        kind: 'completed',
        credential,
        grantedScopes: [...attempt.requestedScopes],
        expiresAt: null
      };
    }
  };
}
