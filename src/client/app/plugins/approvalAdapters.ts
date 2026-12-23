import { discoverContributions, optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';
import type { ApprovalPresentation, CallApproval } from '@keeco/shared/pluginUI/callPresentation';
import type { ToolApprovalMode } from '@keeco/contracts';

export const approvalModeLabels = optionalContribution<Record<ToolApprovalMode, string>>(
  'session.approvalModeLabels',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.approvalModeLabels.ts',
    { eager: true, import: 'default' }
  )
);

export const approvalPresentations = discoverContributions<ApprovalPresentation>(
  'session.approval',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.approval.ts',
    { eager: true, import: 'default' }
  )
);

export function recordedApproval(context: CallApproval) {
  for (const presenter of approvalPresentations) {
    const review = presenter.describe(context);
    if (review) return review;
  }
}

export function allowsTaskPermission(request: ApprovalRequest) {
  return (
    !!approvalModeLabels &&
    approvalPresentations.every((presenter) => presenter.allowTaskPermission?.(request) !== false)
  );
}
