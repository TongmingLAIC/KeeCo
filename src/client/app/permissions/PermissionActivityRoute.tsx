import PermissionActivity, {
  type OperationApproval,
  type OperationReason
} from '@keeco/plugins/permission-control/client/activity';
import { listSessions, getSessionItems } from '../session/sessionApi';
import { capabilityName, presentCall, record } from '../session/callPresentation';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { ContentState } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { UIAvailabilityContext } from '@keeco/shared/pluginUI';
import { Link } from 'react-router-dom';
import { useContext } from 'react';

export default function PermissionActivityRoute() {
  const availability = useContext(UIAvailabilityContext);
  const loading = availability && !availability.ready && !availability.error;
  return (
    <SlotOutlet
      name="permission.records"
      entryKey="activity"
      bundledPluginKey="keeco.permission-control"
      owner={{ scopeKey: 'permission-activity' }}
      fallback={
        <ContentState
          layout="fill"
          title={copy('权限许可')}
          description={copy(loading ? '正在读取插件状态' : '插件已停用或暂不可用')}
          actions={
            !loading && (
              <Link to="/market/plugins?plugin=%40keeco%2Fplugins%2Fpermission-control">
                {copy('插件管理')}
              </Link>
            )
          }
        />
      }
    />
  );
}

export function PermissionActivityView() {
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
}
