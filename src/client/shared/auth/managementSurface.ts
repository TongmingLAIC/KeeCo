import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useContext } from 'react';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { readHostBridge } from '../host/hostBridge';

/** The backend advertises route availability and enforces resource authorization. */
export function hasManagementSurface(
  user:
    | { kind?: string; productSurface?: 'application' | 'web'; managementAvailable?: boolean }
    | null
    | undefined
): boolean {
  return user?.managementAvailable ?? user?.productSurface === 'web';
}

export function hasManagementEntry(user: Parameters<typeof hasManagementSurface>[0]): boolean {
  return !readHostBridge() && hasManagementSurface(user);
}

export function hasWebConsoleEntry(user: Parameters<typeof hasManagementSurface>[0]): boolean {
  return user?.productSurface === 'web' && user.kind !== 'local-owner' && hasManagementEntry(user);
}

export function useManagementSurface(): boolean {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const auth = useContext(AuthContext);
  return hasManagementSurface(auth?.user);
}
