import type { BuiltinToolContribution } from '../../types.js';
import { projectFileNativeTools, type ProjectFileToolHost } from '../index.js';
import type { RevisionTasks } from '../../../libraries/evidence/revision-tasks.js';

type Options = {
  session: () =>
    (ProjectFileToolHost & { revisionTasks?: Pick<RevisionTasks, 'beforePublish'> }) | null;
};

export default {
  order: 90,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return projectFileNativeTools(options.session, async (run) => {
        await options.session()?.revisionTasks?.beforePublish(run);
      });
    }
  }
};
