import { mobileControlPayloads } from '@keeco/contracts/mobile-control';
import { RouteError } from '@keeco/contracts/host-route';
import {
  runApprovalRoutes,
  runPermissionDecision,
  type CapabilityPermissions,
  type RunApprovalRouteContext
} from '@keeco/execution-plane/harness-portable';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import { trustedRouteEntry } from './trusted-route-entry.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';
import type { openMobileHarness } from './harness-runtime.js';

type Runtime = Awaited<ReturnType<typeof openMobileHarness>>;

const invalid = {
  ok: false,
  status: 400,
  code: 'invalid_request',
  message: '请求参数不合法。'
} as const;
const failure = () =>
  ({
    ok: false,
    status: 503,
    code: 'execution_unavailable',
    message: '状态或权限已变化，请刷新后重试。'
  }) as const;

/** The caller is always the local owner; the bridge never supplies an actor. */
export function buildTrustedControlEntries(input: {
  resolveOwner(): Promise<TrustedLocalOwnerView | null>;
  runtime(): Promise<Runtime | null>;
  stores(): TrustedSessionStores;
  permissions: CapabilityPermissions;
  refresh(tenantId: string, sessionId: string): Promise<void>;
  kick(): void;
}): Map<string, TrustedEntryHandler> {
  const settled = async (run: { tenantId: string; sessionId?: string | null }) => {
    input.kick();
    if (run.sessionId) await input.refresh(run.tenantId, run.sessionId);
  };
  const entries = new Map<string, TrustedEntryHandler>();
  for (const route of runApprovalRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<RunApprovalRouteContext>(route, {
        payload: mobileControlPayloads[route.operation],
        invalid,
        failure,
        async context() {
          const identity = (await input.resolveOwner())?.scope;
          if (!identity) throw new RouteError(401, 'authentication_required', '请重新打开 KeeCo。');
          const owner = await input.runtime();
          if (!owner) throw new RouteError(503, 'execution_unavailable', '执行服务暂不可用。');
          const runs = input.stores().runs;
          return {
            store: runs,
            bridgedApprovals: owner.approvals,
            async owner(run) {
              const principal = run.input.principal;
              if (
                run.tenantId !== identity.tenantId ||
                principal?.subject.kind !== 'user' ||
                principal.subject.id !== identity.userId
              )
                return null;
              // A run whose session authorization was revoked is no longer the caller's.
              if (run.input.sessionContext && !(await runs.revalidateSessionRun(run.id)).ok)
                return null;
              return principal;
            },
            decide: runPermissionDecision({
              store: runs,
              capabilityPermissions: input.permissions,
              bridgedApprovals: owner.approvals,
              decided: settled
            }),
            changed: settled
          };
        }
      })
    );
  return entries;
}
