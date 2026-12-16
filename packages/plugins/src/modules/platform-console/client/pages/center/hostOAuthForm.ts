import type { HostOAuthSettings, UpdateHostOAuthRequest } from '@keeco/shared/api';
import { isHostOAuthCallbackUrl } from './hostOAuth';

export interface HostOAuthFormValues {
  enabled: boolean;
  clientId: string;
  clientSecret?: string;
  redirectUri?: string;
}

export interface FeishuSetupReadiness {
  credentialsReady: boolean;
  loginReady: boolean;
}

export function hostOAuthSettingsToForm(settings: HostOAuthSettings): HostOAuthFormValues {
  return {
    enabled: settings.enabled,
    clientId: settings.clientId ?? '',
    clientSecret: undefined,
    redirectUri: settings.redirectUri ?? ''
  };
}

/** Feishu login update. The stored messaging flag is sent back unchanged because the
 * endpoint writes every flag; absent event secrets are kept by the store. */
export function buildFeishuOAuthUpdateRequest(
  values: HostOAuthFormValues,
  settings: HostOAuthSettings
): UpdateHostOAuthRequest {
  const body: UpdateHostOAuthRequest = {
    enabled: values.enabled,
    clientId: values.clientId.trim(),
    redirectUri: values.redirectUri?.trim() ?? '',
    messagingEnabled: Boolean(settings.messagingEnabled)
  };
  const secret = trimOptional(values.clientSecret);
  if (secret) body.clientSecret = secret;
  return body;
}

export function getFeishuSetupReadiness(
  values: HostOAuthFormValues,
  settings: HostOAuthSettings,
  hostname?: string
): FeishuSetupReadiness {
  const clientIdReady = Boolean(values.clientId.trim());
  const clientSecretReady = Boolean(trimOptional(values.clientSecret) || settings.hasClientSecret);
  const credentialsReady = clientIdReady && clientSecretReady;
  const loginReady =
    !values.enabled ||
    (credentialsReady && isHostOAuthCallbackUrl('feishu', values.redirectUri ?? '', hostname));
  return { credentialsReady, loginReady };
}

function trimOptional(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
