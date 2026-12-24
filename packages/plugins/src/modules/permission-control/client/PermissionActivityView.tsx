import PermissionActivity, {
  type OperationApproval,
  type OperationReason
} from '@keeco/plugins/permission-control/client/activity';
import type { RuntimeSessionHistory } from '@keeco/shared/pluginUI/runtime';
import { record } from '@keeco/shared/pluginUI/callValues';
import { capabilityName } from '@keeco/shared/pluginUI/capabilityNames';

export function createActivityView({
  listSessions,
  getSessionItems,
  presentCall
}: RuntimeSessionHistory) {
  return function PermissionActivityView() {
    return (
      <PermissionActivity
        operationName={capabilityName}
        sessions={(cursor) => listSessions({ cursor, limit: 50 })}
        history={async (id, before, signal) => {
          const page = await getSessionItems(id, { before, limit: 100, signal });
          return {
            before: page.hasMore ? page.before : undefined,
            rows: page.items
              .flatMap((item) => {
                if (item.kind !== 'call') return [];
                const payload = record(item.payload);
                const call = presentCall(payload);
                if (call.identity === 'model.generate' || !payload?.callId) return [];
                const approval = record(payload.approval);
                const status = approval?.status;
                const decided: OperationApproval | null =
                  status === 'pending'
                    ? 'pending'
                    : status === 'rejected'
                      ? 'rejected'
                      : status === 'approved'
                        ? typeof approval?.decidedBy === 'string' &&
                          approval.decidedBy.startsWith('policy:')
                          ? 'policy'
                          : 'allowed'
                        : status === 'cancelled'
                          ? 'cancelled'
                          : null;
                const reason = approval?.reason;
                const asked: OperationReason | null =
                  reason === 'mandatory-confirmation' ||
                  reason === 'delegation-required' ||
                  reason === 'operation-confirmation'
                    ? reason
                    : null;
                return [
                  {
                    id: item.itemId,
                    runId: typeof payload.runId === 'string' ? payload.runId : undefined,
                    callId: typeof payload.callId === 'string' ? payload.callId : undefined,
                    at: typeof payload.createdAt === 'string' ? payload.createdAt : undefined,
                    action: call.label,
                    approval: decided,
                    reason: asked,
                    outcome: { status: call.status, summary: call.resultSummary }
                  }
                ];
              })
              .reverse()
          };
        }}
      />
    );
  };
}
