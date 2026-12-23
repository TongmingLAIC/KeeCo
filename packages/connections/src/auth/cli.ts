import type { AuthStep, AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ProviderDefinition
} from '../registry.js';
import { AuthMethodError, requireInputKind } from './common.js';

function commandFor(provider: ProviderDefinition) {
  const command = provider.hooks.cliCommand;
  return provider.authMethods.includes('cli') && command && /^[a-z][a-z0-9-]*$/.test(command)
    ? command
    : undefined;
}

export function createCliAuthMethod(): AuthMethodDefinition {
  return {
    id: 'cli',
    available(
      provider: ProviderDefinition,
      _app: ProviderAppView | null,
      host: HostFacts
    ): boolean {
      const command = commandFor(provider);
      return !!command && Object.hasOwn(host.clis, command);
    },
    async begin(attempt: AttemptHandle): Promise<AuthStep> {
      const command = commandFor(attempt.provider);
      if (!command) throw new AuthMethodError('cli_unavailable', '提供方未登记登录工具');
      await attempt.putSecret('cli_started_at', new Date().toISOString());
      return { kind: 'run-cli', command, status: 'waiting' };
    },
    async continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult> {
      requireInputKind(input, 'cli-completed');
      if (attempt.step?.kind !== 'run-cli' || attempt.step.command !== commandFor(attempt.provider))
        throw new AuthMethodError('cli_changed', '登录工具已变更，请重新授权');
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
