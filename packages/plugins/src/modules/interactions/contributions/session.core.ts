import type { CoreSessionTools } from '../../../composition/slots/session.core.js';
import { sessionHumanInputTool } from '../human-input-tool.js';
export default {
  order: 10,
  value: [
    { order: 10, ids: [sessionHumanInputTool.id] },
    { order: 40, ids: ['genui.catalog', 'genui.publish'] }
  ] satisfies CoreSessionTools[]
};
