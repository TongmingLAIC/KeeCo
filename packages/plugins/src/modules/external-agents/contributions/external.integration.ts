import { delimiter, dirname, join } from 'node:path';
import type { ExternalIntegration } from '../../../composition/slots/external.integration.js';
import { externalAgentConnectionAvailability } from '../availability.js';
import { externalAgentPlugins } from '../plugin-catalog.js';
import { supportsNativeSessionResume } from '../catalog-links.js';
import { createNativeAgentCatalogPlugin } from '../catalog-plugin.js';
import { codexSkillFramework } from '../skill-framework.js';
import { NativeRunningAgents } from '../native-running.js';
import {
  desktopSearchDirectories,
  nodeDiscoveryIo,
  nodeDiscoverySystem
} from '../executable-discovery.js';
import { projectExternalActivity } from '../presentation.js';
import { DesktopExternalAgentDiscovery } from '../discovery.js';
import { DesktopExternalAgentSetup } from '../setup.js';
import { ExternalProjectGrants } from '../project-grants.js';
import { openExternalAgentStore } from '../store.js';
import { loadExternalConnection } from '../plugin-host.js';
const value: ExternalIntegration = {
  releases: externalAgentPlugins,
  supportsNativeSessionResume,
  externalAgentConnectionAvailability,
  projectExternalActivity,
  skillFrameworks: (...args) => [codexSkillFramework(...args)],
  runningAgents: (options) => new NativeRunningAgents(options),
  catalog: (ctx) => ctx.nativeAgentCatalog,
  createCatalog: createNativeAgentCatalogPlugin,
  async open({ db, root, configured, active, secrets }) {
    const path = (
      await desktopSearchDirectories({
        system: nodeDiscoverySystem(),
        io: nodeDiscoveryIo(),
        programDir: dirname(process.execPath)
      })
    ).join(delimiter);
    const discovery = new DesktopExternalAgentDiscovery(configured, root, path, active);
    const setup = new DesktopExternalAgentSetup(db, discovery, path, secrets);
    await setup.initialize();
    try {
      const projectGrants = new ExternalProjectGrants(db, root);
      await projectGrants.initialize();
      const store = await openExternalAgentStore(db);
      return {
        discovery,
        setup,
        path,
        projectGrants,
        store,
        connect: (release, runs, authority) =>
          loadExternalConnection(release, {
            shared: { environment: { PATH: path, HOME: root }, store, runs, authority },
            configured,
            fallback: (provider) => ({
              executable: join(root, 'external-agents', 'not-installed', provider),
              home: join(root, 'external-agents', provider, 'profile'),
              workspaceRoot: join(root, 'external-agents', provider, 'workspaces'),
              writable: false,
              timeoutMs: 180000
            }),
            configuration: async (owner, provider) => {
              await discovery.require(provider);
              return setup.configuration(owner, provider);
            }
          })
      };
    } catch (error) {
      await setup.close();
      throw error;
    }
  }
};
export default { order: 0, value };
