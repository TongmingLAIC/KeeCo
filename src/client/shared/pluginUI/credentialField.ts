import { createContext } from 'react';
import type { CredentialAuthorizationPresentation } from './resourceInstallation';
export type CredentialFieldProps = {
  itemId: string;
  configurationKey: string;
  label: string;
  queryScope: string[];
  value: string | null;
  disabled: boolean;
  required?: boolean;
  allowRevoke?: boolean;
  authorizationProvider?: string;
  authorization?: CredentialAuthorizationPresentation | undefined;
  onChange: (value: string | null) => void;
  onBusyChange: (busy: boolean) => void;
};

export const CredentialSourceAccount = createContext<string | null>(null);
