import { sessionHumanInputTool } from '../human-input-tool.js';
import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 0,
  value: {
    module: 'interactions',
    roles: [sessionHumanInputTool],
    conversation: [sessionHumanInputTool.id, 'genui.catalog', 'genui.publish']
  } satisfies SessionPolicy
};
