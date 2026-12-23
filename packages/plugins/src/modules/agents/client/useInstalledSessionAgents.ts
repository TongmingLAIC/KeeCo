import { useQuery } from '@tanstack/react-query';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuth } from '@keeco/shared/auth';
import { pluginResourcesApi } from '@keeco/shared/api/pluginResources';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

/** The same Agent definition can be installed several times, including at different release pins. */
export async function loadInstalledSessionAgents(signal: AbortSignal) {
  const installations = (await pluginResourcesApi.installations(signal, 'agent')).filter(
    (row) => row.desiredState === 'enabled' && row.realizationState === 'ready' && row.admissionOpen
  );
  const agents = await Promise.all(
    installations.map(async (row) => {
      const capacity = { allowAgent: true };
      const state = await pluginResourcesApi.installation(row.id, signal, capacity);
      if (!state.actions?.useInSessionAvailable) return null;
      const selection = await pluginResourcesApi.sessionSelection(row.id, capacity);
      if (!selection.agentId || selection.agentInstallationId !== row.id)
        throw Error(copy('智能体安装已变化，请刷新后重试。'));
      const detail = state.resource ?? (await pluginResourcesApi.detail(row.itemId, signal));
      if (detail.item.id !== row.itemId || detail.item.kind !== 'agent')
        throw Error(copy('智能体安装已变化，请刷新后重试。'));
      return {
        id: selection.agentId,
        installationId: row.id,
        ...(selection.agentInstallationRevisionId
          ? { installationRevisionId: selection.agentInstallationRevisionId }
          : {}),
        name: detail.item.name,
        description: detail.item.summary,
        badge: detail.version.label,
        enterpriseProvided: row.owner.kind === 'enterprise'
      };
    })
  );
  signal.throwIfAborted();
  return agents.filter((agent) => agent !== null);
}

export function useInstalledSessionAgents(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['session-installed-agents', authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) => loadInstalledSessionAgents(signal),
    enabled,
    retry: false
  });
}
