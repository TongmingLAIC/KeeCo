import type { AppStoreSourceInput } from '@keeco/plugin-platform/resources';
import { feishuCredentialApplication } from '../modules/feishu/credential-application.js';

export interface CredentialApplication {
  description(): AppStoreSourceInput;
  providerId: string;
  label: string;
  fields: Readonly<
    Record<string, { identityKinds: readonly ('user' | 'app')[]; authorizationMethod: string }>
  >;
}

/** Trusted installation composition, independent of the credential authority implementation. */
export const credentialApplications: readonly CredentialApplication[] = [
  feishuCredentialApplication
];
