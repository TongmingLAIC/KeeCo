import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { CapabilitySearchProvider } from '@keeco/shared/pluginUI/workspaceSearch';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useAgentCatalog } from '../hooks/catalog';

const useSearch: CapabilitySearchProvider = ({ enabled, unavailable, term }) => {
  const available = enabled && !unavailable.includes('agentCatalog');
  const agents = useAgentCatalog(undefined, { enabled: available, retry: false, staleTime: 0 });
  return {
    source: available ? agents : undefined,
    items:
      available && agents.isSuccess && agents.isFetchedAfterMount
        ? agents.data.map((agent) => ({
            kind: 'agent',
            id: agent.id,
            title: agent.name,
            location: interfaceCopy('智能体'),
            excerpt: agent.description,
            href: '/market/agents?' + new URLSearchParams({ agent: agent.id }),
            otherMatch: [agent.subtitle, ...(agent.tags ?? [])]
              .join(' ')
              .toLocaleLowerCase()
              .includes(term),
            icon: agent.avatarUrl
          }))
        : []
  };
};
export default { value: useSearch } satisfies Contribution<CapabilitySearchProvider>;
