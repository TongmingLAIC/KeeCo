import type { AgentGrants } from '@keeco/shared/pluginUI/agentGrants';
import {
  useTenantAgentGrants,
  useAgentReleaseCatalog,
  useCreateAgentGrant,
  useUpdateAgentGrant
} from '../hooks/catalog';

export default {
  value: {
    useAgentReleaseCatalog,
    useTenantAgentGrants,
    useCreateAgentGrant,
    useUpdateAgentGrant
  } satisfies AgentGrants
};
