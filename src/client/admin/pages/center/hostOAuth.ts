import type { HostOAuthProvider } from '@keeco/shared/api';
import type { TFunction } from 'i18next';

export function providerLabel(t: TFunction, provider: HostOAuthProvider): string {
  return t(`settings.enterprise.providers.${provider}.short`);
}

export function isHostOAuthCallbackUrl(provider: HostOAuthProvider, value: string): boolean {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return false;
    const queryProvider = url.searchParams.get('provider');
    return (
      (url.pathname === '/auth/callback' && queryProvider === provider) ||
      (url.pathname === `/auth/callback/${provider}` && queryProvider === null)
    );
  } catch {
    return false;
  }
}
