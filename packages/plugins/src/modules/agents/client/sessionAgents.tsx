import { useCallback, useMemo } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { Select } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic/ContentState';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useAgentCatalog } from './hooks/catalog';
import { useInstalledSessionAgents } from './useInstalledSessionAgents';

export function useSessionAgents(enabled: boolean, local: boolean) {
  const agents = useAgentCatalog(undefined, { enabled });
  const installedAgents = useInstalledSessionAgents(
    enabled && local && hostCapability('hostProcesses')
  );
  const { error: agentCatalogError, refetch: refetchAgents } = agents;
  const { error: installedAgentCatalogError, refetch: refetchInstalledAgents } = installedAgents;
  const retryAgentCatalog = useCallback(
    () =>
      Promise.all([
        agentCatalogError && refetchAgents(),
        installedAgentCatalogError && refetchInstalledAgents()
      ]),
    [agentCatalogError, installedAgentCatalogError, refetchAgents, refetchInstalledAgents]
  );

  const choices = useMemo(
    () => [...(agents.data ?? []), ...(installedAgents.data ?? [])],
    [agents.data, installedAgents.data]
  );
  return {
    choices,
    published: agents.data,
    loading: agents.isLoading || installedAgents.isLoading,
    error: agentCatalogError || installedAgentCatalogError,
    retry: retryAgentCatalog,
    fetching: agents.isFetching || installedAgents.isFetching
  };
}

export type ReviewAgent = {
  id: string;
  name: string;
  installationId?: string;
  installationRevisionId?: string;
};
export function ReviewAgentPicker({
  agent,
  onSelect,
  disabled
}: {
  agent: ReviewAgent | undefined;
  onSelect: (agent: ReviewAgent | undefined) => void;
  disabled: boolean;
}) {
  const catalog = useSessionAgents(true, true);
  const choices: ReviewAgent[] = catalog.choices;
  const key = (a: ReviewAgent) => a.installationId ?? a.id;
  return (
    <div>
      <Select
        className="sess-member-note-select"
        aria-label="执行核对的智能体"
        placeholder="选择执行核对的智能体"
        disabled={disabled}
        value={agent && key(agent)}
        onChange={(value) => onSelect(choices.find((a) => key(a) === value))}
        options={choices.map((a) => ({ value: key(a), label: a.name }))}
      />
      {catalog.fetching && <ContentState busy title={'正在读取你可用的智能体。'} />}
      {catalog.error && (
        <Button
          htmlType="button"
          onClick={() => {
            void catalog.retry();
          }}
        >
          重新读取智能体
        </Button>
      )}
      {!choices.length && !catalog.fetching && !catalog.error && (
        <p>
          当前没有可用的智能体。<a href="/market/agents">查看智能体</a>
        </p>
      )}
    </div>
  );
}
