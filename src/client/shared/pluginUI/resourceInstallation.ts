import type { ComponentType } from 'react';
import type { AppStoreManifest, ConnectionIndexView } from '@keeco/contracts';
import type {
  PluginResourceDetail,
  PluginResourceInstallationDetail
} from '@keeco/shared/api/pluginResources';

export type ConfigurationField = NonNullable<AppStoreManifest['configuration']>[number];
export type DraftValue = string | number | boolean | null;

export interface ResourceLabels {
  configuration?(field: ConfigurationField): string | undefined;
  permission?(permission: string): string | undefined;
}

export interface InstallationFieldProps {
  installationId: string;
  value: string;
  label: string;
  disabled: boolean;
  dependencyChanged: boolean;
  onChange(value: string): void;
}

export interface ResourceInstallationView {
  scopePlanToInstallation?: boolean;
  installLabel?: string;
  configurationTitle?: string;
  confirmTitle?: string;
  checkLabel?: string;
  dataDeletionDescription?: string;
  errorMessages?: Readonly<Record<string, string>>;
  field?(field: ConfigurationField):
    | {
        label?: string;
        authorizationProvider?: string;
        authorization?: CredentialAuthorizationPresentation;
        dependsOn?: string;
        Editor?: ComponentType<InstallationFieldProps>;
      }
    | undefined;
}
export type ResourceInstallationProvider = (context: {
  resource?: PluginResourceDetail;
  installation?: PluginResourceInstallationDetail;
}) => ResourceInstallationView | undefined;

export function updateInstallationDraft(
  draft: Record<string, DraftValue>,
  key: string,
  next: DraftValue,
  fields: readonly ConfigurationField[],
  presentation?: ResourceInstallationView
) {
  const values = { ...draft, [key]: next };
  if (draft[key] !== next && presentation?.field) {
    for (const candidate of fields) {
      if (presentation.field(candidate)?.dependsOn === key) values[candidate.key] = '';
    }
  }
  return values;
}

export interface CredentialAuthorizationProps {
  providerId: string;
  authMethod?: 'oauth-pkce' | 'device-code' | 'client-credentials' | undefined;
  onClose(): void;
  onAuthorized(connection: ConnectionIndexView): void;
}
export interface CredentialAuthorizationPresentation {
  Dialog: ComponentType<CredentialAuthorizationProps>;
  selectedLabel: string;
  unavailableLabel: string;
  connectLabel: string;
  replaceLabel: string;
}
