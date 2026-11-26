import { createContext, type ComponentType, type ReactNode } from 'react';
import type { McpConnectionInfo } from '@keeco/contracts';
export type ManagedMcpComponent = {
  id: string;
  name: string;
  kind: string;
  descriptor: {
    config?: {
      type?: string;
      url?: string;
      command?: string;
      args?: string[];
      cwd?: string;
      executableId?: string;
    };
  };
};
export type ManagedPluginSnapshot = {
  memoryEndpoint?: string;
  managedRevisionDigest?: string;
  codeApproved?: boolean;
  installation: {
    id: string;
    packageId: string;
    controlVersion: number;
    observedState: string;
    lastError?: string | null;
  };
  revision: {
    packageId: string;
    packageKey: string;
    digest: string;
    originalVersion: string | null;
    components: ManagedMcpComponent[];
  };
  control: { phase: string; acquisitions: { componentId: string; failure?: string }[] };
};
export type ManagedMcpApproval = {
  componentId: string;
  installationId: string;
  packageDigest: string;
  revision: number;
  status: string;
  addresses: string[];
  allowPrivateNetwork: boolean;
  tools: string[];
  connectionInfo?: McpConnectionInfo;
  credentialMethod?: 'none' | 'bearer' | 'headers' | 'environment';
  updatedAt?: string;
};

export interface CatalogConnectionPresentation {
  key: string;
  ownApprovals?: boolean;
  refreshKeys?: readonly (readonly unknown[])[];
  render(context: {
    snapshot: ManagedPluginSnapshot;
    componentId?: string | undefined;
    approvalReady: boolean;
    currentApproval(component: ManagedMcpComponent): ManagedMcpApproval | undefined;
    editor(component: ManagedMcpComponent, compact?: boolean): ReactNode;
    failures: { componentId: string; failure?: string }[];
    describeFailure(reason: string): string;
    revoke(component: ManagedMcpComponent, approval: ManagedMcpApproval): ReactNode;
    busy: boolean;
    actionError?: string | undefined;
    act(kind: 'enable' | 'disable' | 'recover'): Promise<void>;
  }): ReactNode;
}
export interface CatalogMcpPresentation {
  defaultCredentialMethod?: 'bearer';
  tools?(context: { active: boolean; approval: ManagedMcpApproval | undefined }): ReactNode;
}

// Catalog and runtime surfaces use the same host-owned authorization editors.
export type McpManagementContentProps = { packageKey: string; installationId: string } & (
  | { kind: 'sharing'; onIssuing(busy: boolean): void; onComplete(): void }
  | { kind: 'connection'; componentId: string }
);
export const McpManagementContentContext =
  createContext<ComponentType<McpManagementContentProps> | null>(null);
