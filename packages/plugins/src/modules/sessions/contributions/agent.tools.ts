import type { BuiltinToolContribution } from '../../types.js';
import tools, {
  type SessionInteractionTools
} from '../../../composition/bindings/session.interactions.js';
import { builtinCapabilityOwner } from '../../catalog.js';
import { agentRuntimeTools, sessionRuntimeTools, type SessionRuntimeHost } from '../tools.js';

type Options = {
  runtime: Parameters<typeof agentRuntimeTools>[0];
  session: () => SessionRuntimeHost | null;
};

export default {
  order: 50,
  value: {
    prepare(options: Options): BuiltinToolContribution[] {
      return agentRuntimeTools({
        ...options.runtime,
        resourceAccess: options.session,
        planAccess: options.session,
        moduleForCapability: builtinCapabilityOwner,
        async beforeFinish(run, checks) {
          await options.runtime.beforeFinish?.(run, checks);
          await options.session()?.revisionTasks?.beforePublish(run);
        }
      });
    },
    create(options: Options): BuiltinToolContribution[] {
      return sessionRuntimeTools({
        resolve: options.session,
        interactions: (tools as SessionInteractionTools[]).flatMap((create) =>
          create(options.session)
        )
      });
    }
  }
};
