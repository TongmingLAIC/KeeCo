import type { McpManagementContentProps } from '@keeco/shared/pluginUI/catalogManagement';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { ContentState } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { catalogConnectionPresentation } from '../plugins/catalog/managementContributions';
import { PluginMcpSharing } from './PluginMcpSharing';
import { StandardPluginManagement } from './StandardPluginManagement';

export default function McpManagementContent(props: McpManagementContentProps) {
  const { user } = useAuth();
  if (props.kind === 'sharing')
    return isLocalOwner(user) ? (
      <PluginMcpSharing
        drawer
        packageKey={props.packageKey}
        installationId={props.installationId}
        ownerKey={JSON.stringify([authSubjectId(user), user.tenantId])}
        onIssuing={props.onIssuing}
        onComplete={props.onComplete}
      />
    ) : (
      <ContentState title={copy('当前账号无权查看连接授权。')} />
    );
  return (
    <StandardPluginManagement
      packageKey={props.packageKey}
      installationId={props.installationId}
      componentId={props.componentId}
      connectionOnly
      registrySettings={{}}
      mcpCredentialDraft={props.credentials}
      connectionPresentation={catalogConnectionPresentation(props.packageKey, props.componentId)}
    />
  );
}
