import { feishuAppDescription } from './calendar-releases.js';

/** The application declares credential roles; the host verifies ownership and source admission. */
export const feishuCredentialApplication = {
  description: feishuAppDescription,
  providerId: 'feishu',
  label: '飞书授权',
  fields: {
    credential: { identityKinds: ['user', 'app'], authorizationMethod: 'oauth-pkce' },
    applicationCredential: { identityKinds: ['app'], authorizationMethod: 'client-credentials' }
  }
} as const;
