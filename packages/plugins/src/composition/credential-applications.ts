import type { AppStoreSourceInput } from '@keeco/plugin-platform/resources';
import contributions from './bindings/credential.application.js';

export interface CredentialApplication {
  description(): AppStoreSourceInput;
  providerId: string;
  label: string;
  fields: Readonly<
    Record<string, { identityKinds: readonly ('user' | 'app')[]; authorizationMethod: string }>
  >;
}

/** Trusted installation composition, independent of the credential authority implementation. */
export const credentialApplications: readonly CredentialApplication[] = contributions;
const providers = new Set<string>();
const sources = new Set<string>();
for (const application of credentialApplications) {
  const { providerId } = application;
  const { sourceIdentity, sourceKey, revision } = application.description();
  const source = JSON.stringify([sourceIdentity, sourceKey, revision]);
  if (!providerId || providers.has(providerId) || sources.has(source))
    throw new Error('凭据应用冲突：' + providerId);
  providers.add(providerId);
  sources.add(source);
}
