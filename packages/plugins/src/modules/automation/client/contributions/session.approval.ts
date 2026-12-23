import type { ApprovalPresentation } from '@keeco/shared/pluginUI/callPresentation';
import { automationApproval } from '../sessionApproval';

const presentation: ApprovalPresentation = {
  describe: ({ tool, view, item, items }) => automationApproval(tool, view.input, item, items)
};

export default { order: 60, value: presentation };
