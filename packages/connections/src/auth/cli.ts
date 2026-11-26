import type { AuthStep, AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ProviderDefinition
} from '../registry.js';
import { AuthMethodError, requireInputKind } from './common.js';

/**
 * CLI 登录（§4.4）：受信内置 CLI 承载登录（如腾讯会议的 tencentyun
 * 工具），完成后把凭据写入尝试秘密 `credential`，再由用户/宿主标记
 * `cli-completed`。CLI 读取秘密的能力只授予受信内置包。
 */
export function createCliAuthMethod(options: { command: string }): AuthMethodDefinition {
  return {
    id: 'cli',
    available(
      provider: ProviderDefinition,
      _app: ProviderAppView | null,
      host: HostFacts
    ): boolean {
      // CLI 登录要求本机存在宿主 CLI 通道；host.clis 里登记才可用。
      return provider.authMethods.includes('cli') && Object.hasOwn(host.clis, options.command);
    },
    async begin(attempt: AttemptHandle): Promise<AuthStep> {
      await attempt.putSecret('cli_started_at', new Date().toISOString());
      return { kind: 'run-cli', command: options.command, status: 'waiting' };
    },
    async continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult> {
      requireInputKind(input, 'cli-completed');
      const credential = await attempt.getSecret('credential');
      if (!credential || typeof credential !== 'object') {
        throw new AuthMethodError('cli_not_completed', 'CLI 尚未交回凭据');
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
