import type { HostOAuthProvider } from '@keeco/shared/api';
import type { TFunction } from 'i18next';

export function providerLabel(t: TFunction, provider: HostOAuthProvider): string {
  return t(`settings.enterprise.providers.${provider}.short`);
}

export { isHostOAuthCallbackUrl } from '@keeco/contracts';
