import type { ComponentType, ReactNode } from 'react';
import { optionalContribution } from './discovery';
import { UnavailableSurface } from './optionalSurface';

import type { AccountPresentation } from './accountPresentation';
export type { AccountPresentation } from './accountPresentation';
export { ConnectionReview } from './workspaceConnections';
export { serviceAccountName } from './accountName';
export interface ConnectionAccounts {
  PluginServiceAccounts: ComponentType<{
    provider: string;
    presentation?: AccountPresentation;
    /** Omit the section title when a parent already names 连接与授权. */
    embedded?: boolean;
    summary?: boolean;
    compact?: boolean;
    readOnly?: boolean;
  }>;
  ServiceAccountReview: ComponentType<{
    logo: ReactNode;
    service: string;
    domain: string;
    name: string;
    status: string;
    active: boolean;
    permissions: string[];
    children: ReactNode;
    onDisconnect?: (() => Promise<void>) | undefined;
    onClose(): void;
  }>;
  ConnectionReviewDialog: ComponentType<{
    title: string;
    busy: boolean;
    onCancel(): void;
    children: ReactNode;
  }>;
}
const accounts = optionalContribution<ConnectionAccounts>(
  'connection.accounts',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/connection.accounts.ts',
    { eager: true, import: 'default' }
  )
);
export const PluginServiceAccounts = accounts?.PluginServiceAccounts;
export const ServiceAccountReview = accounts?.ServiceAccountReview ?? UnavailableSurface;
export const ConnectionReviewDialog = accounts?.ConnectionReviewDialog ?? UnavailableSurface;
