import { createContext, type ComponentType, type ReactNode } from 'react';
import type { McpConnectionInfo, ManagedMcpConnection } from '@keeco/contracts';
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
  localFilesRemovable?: boolean;
  standaloneMcp?: true;
  managedConnection?: ManagedMcpConnection;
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
    originalManifest?: { description?: unknown };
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
    editor(component: ManagedMcpComponent, compact?: boolean, readOnly?: boolean): ReactNode;
    failures: { componentId: string; failure?: string }[];
    describeFailure(reason: string): string;
    revoke(component: ManagedMcpComponent, approval: ManagedMcpApproval): ReactNode;
    busy: boolean;
    actionError?: string | undefined;
    act(kind: 'enable' | 'disable' | 'recover'): Promise<void>;
  }): ReactNode;
}
export interface CatalogMcpPresentation {
  tools?(context: { active: boolean; approval: ManagedMcpApproval | undefined }): ReactNode;
}

// Catalog and runtime surfaces use the same host-owned authorization editors.
export type McpManagementContentProps = { packageKey: string; installationId: string } & (
  | { kind: 'sharing'; onIssuing(busy: boolean): void; onComplete(): void }
  | {
      kind: 'connection';
      componentId: string;
      credentials?: import('@keeco/contracts').McpRegistrationCredentialDraft | undefined;
    }
);
export const McpManagementContentContext =
  createContext<ComponentType<McpManagementContentProps> | null>(null);

type InstallationSummary = Pick<ManagedPluginSnapshot, 'managedConnection'> & {
  revision: { packageKey: string };
};
export interface CatalogMemberIdentity {
  alias?: { packageKey: string; name: string };
  embeddedService?: string;
  embedded?: boolean;
}

export interface CatalogManagementProvider {
  embeddedPackage?(serviceKey: string): string | undefined;
  refreshKeys?(pkg?: { builtin?: string }): readonly (readonly unknown[])[];
  connection?(packageKey: string, componentId: string): CatalogConnectionPresentation | undefined;
  connectionHref?(
    packageKey: string,
    componentId: string,
    installationId: string
  ): string | undefined;
  mcp?(packageKey: string, componentId: string): CatalogMcpPresentation | undefined;
  memberIdentity?(
    pkg: { packageKey: string; builtin?: string },
    installation?: Pick<ManagedPluginSnapshot, 'managedConnection'>
  ): CatalogMemberIdentity;
  packageSelection?(
    requested: string | null,
    panel: string | null,
    installationId: string | null,
    installations: readonly (InstallationSummary & { installation: { id: string } })[]
  ): string | null;
  hiddenPackages?(installations: readonly InstallationSummary[]): readonly string[];
  accountConnectionHref?(section: 'devices' | 'enterprise'): string | undefined;
  packageRedirect?(packageKey: string): string | undefined;
}
