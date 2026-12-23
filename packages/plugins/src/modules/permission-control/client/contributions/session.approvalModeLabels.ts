import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ToolApprovalMode } from '@keeco/contracts';
import { agentPermissionLabels } from '../options';

export default {
  value: { ...agentPermissionLabels, full_access: '完全访问权限' }
} satisfies Contribution<Record<ToolApprovalMode, string>>;
