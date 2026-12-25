import type { BindRunConnectionInput, InvocationContext, RunStore } from '@keeco/agent-runtime';
import { operationScopes, type OperationManifest } from '@keeco/contracts';
import { ConnectionInvokeError, type ConnectionInvocationService } from '@keeco/connections';

export function matchesAccountScopes(operation: OperationManifest, requested: readonly string[]) {
  const actual = new Set(requested);
  const expected = operationScopes(operation, requested);
  return expected.length === actual.size && expected.every((scope) => actual.has(scope));
}

export async function connectorAccount(
  store: Pick<RunStore, 'getRunConnectionPin' | 'bindRunConnection'>,
  service: ConnectionInvocationService,
  runId: string,
  connectorId: string,
  installationId?: string
) {
  const provider = service.connectionScopeOf(connectorId);
  if (!provider) throw new ConnectionInvokeError('provider_missing', '连接器提供方不可用');
  const scope = installationId ? { ...provider, installationId } : provider;
  const pin = await store.getRunConnectionPin(runId, connectorId, scope);
  const verify = (subject?: string) => {
    if (!subject || (pin?.subject && pin.subject !== subject))
      throw new ConnectionInvokeError('connection_reauth', '外部账号已变更，请重新连接原账号');
    return { scope, subject };
  };
  return {
    scope,
    pinned: pin?.selection,
    verify,
    async bindPlugin(
      invocation: InvocationContext,
      permission: NonNullable<BindRunConnectionInput['bundlePermission']>,
      connectionId: string,
      subject: string
    ) {
      if (
        !installationId ||
        invocation.runId !== runId ||
        !invocation.bindingDigest ||
        (pin && (pin.selection.kind !== 'local' || pin.selection.connectionId !== connectionId))
      )
        throw new ConnectionInvokeError('authorization_refused', '插件所选账号与原运行不一致');
      const bound = await store.bindRunConnection({
        runId,
        callId: invocation.callId,
        attemptId: invocation.attemptId,
        generation: invocation.generation,
        bindingDigest: invocation.bindingDigest,
        connectorId,
        account: verify(subject),
        bundlePermission: permission,
        selection: { kind: 'local', connectionId }
      });
      if (bound?.kind !== 'local' || bound.connectionId !== connectionId)
        throw new ConnectionInvokeError('authorization_refused', '插件账号选择已变化，请重新发起');
    }
  };
}
