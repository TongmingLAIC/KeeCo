import type {
  CatalogConnectionPresentation,
  CatalogMcpPresentation
} from '@keeco/shared/pluginUI/catalogManagement';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ManagedMcpConnection } from '@keeco/contracts';
import { MemoryConnectionPanel } from './MemoryConnectionPanel';
import { MemoryLibraryTools } from './MemoryLibraryTools';
import { isLinkeeMemRegistration, linkeeMemPluginHref, memoryManagement } from '../public';

function memoryEndpoint(row?: { managedConnection?: ManagedMcpConnection }) {
  const connection = row?.managedConnection;
  return connection?.serviceKey === memoryManagement.key ? connection.endpoint : undefined;
}

export const memoryConnectionPresentation: CatalogConnectionPresentation = {
  key: 'memory',
  ownApprovals: true,
  refreshKeys: [['linkeemem-server']],
  render({
    snapshot: row,
    componentId,
    approvalReady,
    currentApproval,
    editor,
    failures,
    describeFailure,
    revoke,
    busy,
    actionError,
    act
  }) {
    const declared = row.revision.components.find(
      (c) =>
        c.kind === 'mcp-server' &&
        (!componentId || c.id === componentId) &&
        isLinkeeMemRegistration(row.revision.packageKey, c.id)
    );
    const endpoint = memoryEndpoint(row);
    const component =
      declared && endpoint
        ? {
            ...declared,
            descriptor: {
              ...declared.descriptor,
              config: { ...declared.descriptor.config, url: endpoint }
            }
          }
        : declared;
    if (!component?.descriptor.config?.url) return null;
    if (!approvalReady) return editor(component, true);
    const approval = currentApproval(component);
    const serviceIssue = failures.find((item) => item.componentId === component.id)?.failure;
    const issue = serviceIssue ?? row.installation.lastError;
    return (
      <MemoryConnectionPanel
        key={row.installation.id + ':' + (approval?.revision ?? 0)}
        status={row.installation.observedState}
        phase={row.control.phase}
        approval={approval}
        serviceIssue={serviceIssue}
        diagnosis={issue ? describeFailure(issue) : undefined}
        revoke={approval && revoke(component, approval)}
        actionError={actionError}
        busy={busy}
        act={act}
        config={(readOnly) => editor(component, true, readOnly)}
      />
    );
  }
};
export function memoryMcpPresentation(
  packageKey: string,
  componentId: string
): CatalogMcpPresentation | undefined {
  if (!isLinkeeMemRegistration(packageKey, componentId)) return undefined;
  return {
    tools: ({ active, approval }) =>
      active && approval?.status === 'approved' && !!approval.tools.length ? (
        <>
          <p>{interfaceCopy('会话可按需发现此记忆库的工具。')}</p>
          <MemoryLibraryTools tools={approval.tools} />
        </>
      ) : null
  };
}
export function memoryCatalogConnection(packageKey: string, componentId: string) {
  return isLinkeeMemRegistration(packageKey, componentId)
    ? memoryConnectionPresentation
    : undefined;
}

export function memoryConnectionManagementHref(
  packageKey: string,
  componentId: string,
  installationId: string
) {
  if (isLinkeeMemRegistration(packageKey, componentId)) return linkeeMemPluginHref(installationId);
}
export function memoryMemberIdentity(
  pkg: { packageKey: string; builtin?: string },
  installation?: { managedConnection?: ManagedMcpConnection }
) {
  const endpoint = memoryEndpoint(installation);
  return {
    ...(endpoint && pkg.packageKey !== 'linkeemem'
      ? { alias: { packageKey: 'linkeemem', name: 'LinkeeMem' } }
      : {}),
    ...(pkg.builtin === 'memory'
      ? { embeddedService: memoryManagement.key, embedded: !endpoint }
      : {})
  };
}
export function memoryCatalogSelection(
  requested: string | null,
  panel: string | null,
  installationId: string | null,
  installations: readonly {
    managedConnection?: ManagedMcpConnection;
    installation: { id: string };
    revision: { packageKey: string };
  }[]
) {
  const client = installations.find(
    (row) => memoryEndpoint(row) && row.revision.packageKey !== 'linkeemem'
  );
  return panel === 'mcp' &&
    requested === 'linkeemem' &&
    client &&
    installationId === client.installation.id
    ? client.revision.packageKey
    : !panel && client && requested === client.revision.packageKey
      ? 'linkeemem'
      : requested;
}
export function memoryHiddenCatalogPackages(
  installations: readonly {
    managedConnection?: ManagedMcpConnection;
    revision: { packageKey: string };
  }[]
) {
  const client = installations.find(
    (row) => memoryEndpoint(row) && row.revision.packageKey !== 'linkeemem'
  );
  return client ? [client.revision.packageKey] : [];
}

export function memoryCatalogRefreshKeys(pkg?: {
  builtin?: string;
}): readonly (readonly unknown[])[] {
  return pkg?.builtin === 'memory' ? [['linkeemem-server']] : [];
}
