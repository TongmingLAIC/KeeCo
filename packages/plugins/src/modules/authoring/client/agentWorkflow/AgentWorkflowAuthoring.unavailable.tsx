import { HostCapabilityUnavailable } from '@keeco/components/advanced/HostCapabilityUnavailable';
import { Button } from '@keeco/components/basic/Controls';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useNavigate } from 'react-router-dom';
import type { AgentWorkflowAuthoringProps } from './AgentWorkflowAuthoring';

export { resolveAgentWorkbenchKind, resolveAgentWorkbenchMode } from './workbenchKind';

/** Stands in for the authoring workbench on a host that does not ship it. */
export default function AgentWorkflowAuthoringUnavailable({
  kind,
  navigation
}: AgentWorkflowAuthoringProps) {
  useInterfaceLanguage();
  const navigate = useNavigate();
  const library =
    kind === 'workflow' ? navigation.workflowLibraryHref : navigation.agentLibraryHref;
  return (
    <HostCapabilityUnavailable
      capability="workflowCanvas"
      layout="fill"
      actions={<Button onClick={() => navigate(library)}>{interfaceCopy('返回')}</Button>}
    />
  );
}
