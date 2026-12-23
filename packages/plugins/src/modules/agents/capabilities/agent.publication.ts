import type { AgentPublicationPort } from '../../../libraries/publication/agent.js';
import { AppStoreError, type AppStoreSourceRecord } from '@keeco/plugin-platform/resources';
import type { InstallationScope } from '../../../composition/installation-providers.js';
import type { SkillDependencySource } from '../skill-dependency.js';
import {
  AgentInstallationHost,
  agentSourceIdentity,
  type NativeAgentHost
} from '../installation-host.js';
import { AgentPublicationSource } from '../publication.js';

export { AgentPublicationSource, type AgentPublicationAuthority } from '../publication.js';
export { AgentInstallationHost, type NativeAgentHost };
export type { InstalledAgentConsumption } from '../installation-host.js';

export interface AgentPublicationServices {
  readonly AgentPublicationSource: typeof AgentPublicationSource;
  attachAgentSource(source: AgentPublicationSource): void;
  readonly agentHost: AgentInstallationHost | undefined;
  attachAgentHost(host: NativeAgentHost): AgentInstallationHost;
}

export function agentPublication(
  scope: InstallationScope,
  skills: () => SkillDependencySource | undefined
) {
  let source: AgentPublicationSource | undefined;
  let current: AgentInstallationHost | undefined;
  const services: AgentPublicationServices = {
    AgentPublicationSource,
    attachAgentSource(value) {
      if (scope.disposed()) throw new AppStoreError('app_store_unavailable');
      if (source && source !== value) throw new AppStoreError('app_store_source_drift');
      source = value;
    },
    get agentHost() {
      return current;
    },
    attachAgentHost(host) {
      const skillSource = skills();
      if (scope.disposed() || current || !source || !skillSource)
        throw new AppStoreError('app_store_unavailable');
      current = new AgentInstallationHost(
        scope.catalog,
        scope.installations,
        source,
        skillSource,
        host
      );
      current.start();
      return current;
    }
  };
  return {
    services: services satisfies AgentPublicationPort,
    identity: agentSourceIdentity,
    get source() {
      return source;
    },
    get current() {
      return current;
    },
    get consumer() {
      return current;
    },
    matches({ sourceIdentity }: AppStoreSourceRecord) {
      return sourceIdentity === agentSourceIdentity;
    }
  };
}
