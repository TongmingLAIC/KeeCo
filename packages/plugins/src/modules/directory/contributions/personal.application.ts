import type { PersonalApplication } from '../../../composition/slots/personal.application.js';
import { localDirectoryAuthority } from '../host/authority.js';
import { registerPersonalContactRoutes } from '../host/routes.js';
import {
  createPersonalContactsPlugin,
  personalContactTools,
  PersonalContacts
} from '@keeco/plugins/directory';

export default {
  order: 70,
  value: {
    domain: 'directory',
    destination: '本机个人通讯录',
    policyAliases: true,
    async open(host) {
      if (host.platform !== 'desktop') return;
      const authority = localDirectoryAuthority({
        plugin: () => host.admission,
        authorization: host.authorization,
        owner: host.owner,
        policy: host.policy
      });
      const service = await PersonalContacts.sqlite(host.database, authority.admission);
      return {
        registration: {
          name: '@keeco/plugins/directory',
          plugin: createPersonalContactsPlugin(service, authority.evaluator, 'host')
        },
        dispose: () => service.dispose(),
        routes(app) {
          registerPersonalContactRoutes(app, {
            service,
            resolve: async (request) => {
              const principal = host.principal(request);
              return principal?.kind === 'local-owner'
                ? { ownerId: principal.ownerId, invocation: { kind: 'human', principal } }
                : null;
            }
          });
        },
        tools: (context, authorize) =>
          personalContactTools(() => context.get('personalContacts'), authorize)
      };
    }
  } satisfies PersonalApplication
};
