import {
  isReleaseModule,
  accountOperationManifests,
  canonicalPluginContract,
  pluginAccountOperation,
  pluginAccountPermission,
  pluginContractOf,
  principalScope,
  providerManifestOf
} from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';

import type { ConnectorDefinition, ConnectorExec } from '@keeco/connections';
import { ConnectionInvokeError, mountAccountProvider } from '@keeco/connections/portable';
import { KernelRefusal, type KernelInstallation, type KernelPort } from '@keeco/harness/kernel';
import type {
  Account,
  AccountHandle,
  AccountUse,
  Call,
  Connections,
  Tools
} from '@keeco/kernel-api';
import { pluginOf, type KernelAdmission, type OpenTransactions } from './kernel-admission.js';
import type { JobAccountAuthority } from './kernel-jobs.js';

const denied = () => new KernelRefusal('denied', '此操作没有声明对应的账号权限。');
const withdrawn = () => new KernelRefusal('withdrawn', '原账号或应用授权已变更，请重新核对。');
const required = () => new KernelRefusal('connection_required', '请选择并授权此操作需要的账号。');

type AccountPermission = NonNullable<ReturnType<typeof pluginAccountPermission>>;
const approved = new WeakMap<Call, Set<string>>();

// The plugin keeps the reference. The scheduler can compare it without storing account details.
function accountDigest(
  permission: AccountPermission,
  { connectionId, subject }: NonNullable<AccountUse['account']>
) {
  return sha256Hex(canonicalPluginContract([permission.capability, connectionId, subject]));
}

export function planAccount(
  installation: KernelInstallation,
  call: Call,
  id: string | undefined,
  account: AccountUse['account']
) {
  const { entry, calls } = installation;
  const permission = id && pluginAccountPermission(pluginContractOf(entry.fiber), undefined, id);
  if (!permission) {
    if (account) throw denied();
    return null;
  }
  if (!permission.job || permission.capability.entry !== entry.fiber.entry?.options.id)
    throw denied();
  if (!account?.connectionId || !account.subject) throw required();
  const digest = accountDigest(permission, account);
  const source = calls.sourceOf(call);
  if (source.origin === 'user' && approved.get(call)?.has(digest)) return digest;
  if (source.origin === 'job' && (source.evidence as JobAccountAuthority)?.digest === digest)
    return digest;
  throw denied();
}

function refusal(error: unknown, started = false) {
  if (started) return new KernelRefusal('outcome_unknown', '请求可能已生效，请先核对原操作。');
  if (error instanceof KernelRefusal) return error;
  if (error instanceof ConnectionInvokeError) {
    if (['connection_required', 'connection_expired', 'connection_scope'].includes(error.code))
      return required();
    if (
      [
        'authorization_refused',
        'connection_forbidden',
        'connection_reauth',
        'connector_operation_updated',
        'connector_canceled'
      ].includes(error.code)
    )
      return withdrawn();
  }
  return new KernelRefusal('unavailable', '账号服务暂不可用。');
}

type Handler = Parameters<Tools['bind']>[1];
const handlers = new WeakMap<KernelInstallation['calls'], Map<string, Handler>>();
export function bindAccountTool(
  { entry, calls }: KernelInstallation,
  id: string,
  handler: Handler
) {
  const permission = pluginAccountPermission(pluginContractOf(entry.fiber), undefined, id);
  if (!permission) return;
  if (
    !isReleaseModule(entry.fiber) ||
    permission.capability.entry !== entry.fiber.entry?.options.id
  )
    throw denied();
  const map = handlers.get(calls) ?? new Map<string, Handler>();
  handlers.set(calls, map);
  return entry.effect(() => {
    if (map.has(permission.id)) throw new Error('Duplicate account operation: ' + id);
    map.set(permission.id, handler);
    return () => map.delete(permission.id);
  }, 'account tool ' + id);
}

export class KernelConnections implements KernelPort<'connections'> {
  readonly inject = ['connections'];
  constructor(
    private readonly transactions: OpenTransactions,
    private readonly admission: () => KernelAdmission | undefined
  ) {}
  open(installation: KernelInstallation): Connections {
    const { entry, calls } = installation;
    const declaration = pluginContractOf(entry.fiber);
    const trusted = isReleaseModule(entry.fiber);
    const plugin = pluginOf(installation);
    const host = entry.connections;
    const dispatches = new WeakMap<
      Call,
      NonNullable<ConnectorExec['accountDispatch']> & Pick<ConnectorExec, 'secret'>
    >();
    const service = () => {
      if (!host?.available || !host.invocation)
        throw new KernelRefusal('unavailable', '账号服务暂不可用。');
      return host.invocation;
    };
    const declared = (provider: string) => {
      const definition =
        declaration?.specVersion === '1.1'
          ? declaration.connections?.find((c) => c.id === provider)
          : undefined;
      if (!trusted || !definition || !('endpoints' in definition)) throw denied();
      return definition;
    };
    const live = async (call: Call) => {
      if (this.transactions.of(call))
        throw new KernelRefusal('denied', '请在提交本地变更后访问外部账号。');
      const source = calls.sourceOf(call);
      if (source.origin === 'channel' || !principalScope(source.principal)) throw denied();
      if (dispatches.has(call)) return;
      const admission = this.admission();
      if (admission) await admission.admit({ plugin, source }, async () => {});
      else if (source.origin !== 'agent') throw denied();
      calls.assertLive(call);
    };
    const accounts = async (call: Call, provider: string): Promise<readonly Account[]> => {
      declared(provider);
      await live(call);
      const source = calls.sourceOf(call);
      const job =
        source.origin === 'job' ? (source.evidence as JobAccountAuthority | undefined) : undefined;
      const permission =
        source.permission && pluginAccountPermission(declaration, provider, source.permission);
      const selected = dispatches.get(call)?.account;
      if (source.origin === 'agent' && (!selected || !permission)) throw denied();
      if (source.origin === 'job' && (!job?.digest || !permission || !permission.job))
        throw denied();
      try {
        const rows = await service().accounts(call.principal, provider);
        await live(call);
        if (selected)
          return rows.filter(
            (row) => row.connectionId === selected.connectionId && row.subject === selected.subject
          );
        if (job && permission) {
          await job.verify();
          return rows.filter((row) => accountDigest(permission, row) === job.digest);
        }
        return rows;
      } catch (error) {
        throw refusal(error);
      }
    };
    return {
      provider: (id, protocol) => {
        const definition = declared(id);
        if (!declaration) throw denied();
        const groups = new Map<string, Map<string, string>>();
        for (const cap of declaration.capabilities) {
          const operation = pluginAccountOperation(cap);
          if (
            operation?.provider !== id ||
            operation.capability.entry !== entry.fiber.entry?.options.id
          )
            continue;
          const ops = groups.get(operation.connectorId) ?? new Map<string, string>();
          ops.set(operation.operationId, operation.id);
          groups.set(operation.connectorId, ops);
        }
        const adapters = [...groups].map(([group, ops]) => ({
          group,
          ops,
          operations: accountOperationManifests(declaration, id, group).filter((o) => ops.has(o.id))
        }));
        const { needsSecret, marksOwnWrites, ...implementation } =
          typeof protocol === 'function'
            ? protocol(
                providerManifestOf(definition),
                adapters.flatMap(({ ops, operations }) =>
                  operations.map((op) => ({
                    permission: ops.get(op.id)!,
                    id: op.id,
                    scoped: !!(op.requiredScopes.length || op.requiredScopeAlternatives?.length)
                  }))
                )
              )
            : { hooks: protocol };
        if (needsSecret && (!definition.secret || !definition.authMethods.includes('secret-input')))
          throw denied();
        return mountAccountProvider(
          entry,
          { ...implementation, ...providerManifestOf(definition) },
          adapters.map(({ group, ops, operations }): ConnectorDefinition => {
            const bound = (name: string) => handlers.get(calls)?.get(ops.get(name) ?? '');
            return {
              ...(needsSecret ? { needsSecret, marksOwnWrites: !!marksOwnWrites } : {}),
              id: group,
              provider: id,
              version: operations[0]!.version,
              operations,
              includeGrant: true,
              boundTool: (name) => !!bound(name),
              async invoke(name, input, exec) {
                const handler = bound(name);
                const dispatch = exec.accountDispatch;
                const permission = ops.get(name);
                if (
                  !handler ||
                  !permission ||
                  !dispatch ||
                  dispatch.principal.kind !== 'agent-run' ||
                  exec.authority.runId !== dispatch.principal.runId
                )
                  throw denied();
                return calls.run(
                  {
                    origin: 'agent',
                    permission,
                    principal: dispatch.principal,
                    signal: exec.signal
                  },
                  async (call) => {
                    dispatches.set(
                      call,
                      needsSecret && exec.secret ? { ...dispatch, secret: exec.secret } : dispatch
                    );
                    try {
                      return await handler(input, call);
                    } finally {
                      dispatches.delete(call);
                    }
                  },
                  {
                    key: exec.authority.idempotencyKey ?? exec.authority.callId,
                    requestResource: async (): Promise<never> => {
                      throw denied();
                    }
                  }
                );
              }
            };
          })
        );
      },
      accounts,
      open: async (call, use) => {
        const source = calls.sourceOf(call);
        const permission = pluginAccountPermission(declaration, undefined, use.permission);
        if (!permission || permission.capability.entry !== entry.fiber.entry?.options.id)
          throw denied();
        const { provider, connectorId, operationId } = permission;
        declared(provider);
        const lane = service();
        const op = lane.operationOf(connectorId, operationId);
        if (
          !op ||
          op.version !== permission.capability.version ||
          op.effect !== permission.capability.effect ||
          lane.connectionScopeOf(connectorId)?.providerId !== provider
        )
          throw withdrawn();
        const write = op.effect !== 'none';
        const match = source.permission === permission.id || source.permission === permission.alias;
        if (
          !match ||
          !entry.fiber.entry ||
          !host.ownsOperation(entry.fiber.entry, connectorId, operationId)
        )
          throw denied();
        const job =
          source.origin === 'job'
            ? (source.evidence as JobAccountAuthority | undefined)
            : undefined;
        if (source.origin === 'job' && (!job || !('key' in call) || !permission.job))
          throw denied();
        const verify = use.verify;
        const validateResourceAuthority = async () => {
          await live(call);
          if (lane !== service() || lane.operationOf(connectorId, operationId) !== op)
            throw withdrawn();
          if (verify) await verify();
          await job?.verify();
          calls.assertLive(call);
        };
        let started = false;
        const markEffectStarted = () => {
          calls.assertLive(call);
          started = true;
        };
        const principal = source.principal;
        const scope = principalScope(principal);
        if (!scope) throw denied();
        const ref = use.account && {
          connectionId: use.account.connectionId,
          subject: use.account.subject
        };
        if (ref && (!ref.connectionId || !ref.subject)) throw required();
        const base = {
          scope,
          connectorId,
          operationId,
          input: {},
          validateResourceAuthority,
          markEffectStarted,
          signal: call.signal
        };
        try {
          await live(call);
          let handle: AccountHandle;
          if (source.origin === 'agent') {
            // The ledger resolved and pinned the account before dispatch. Tool input can only narrow it.
            const dispatch = dispatches.get(call);
            if (!dispatch) throw denied();
            if (
              ref &&
              (ref.connectionId !== dispatch.account.connectionId ||
                ref.subject !== dispatch.account.subject)
            )
              throw withdrawn();
            if (verify) dispatch.restrict(verify);
            // Dispatch owns the request lifetime through the final authorization and receipt.
            const lifetime = new AbortController();
            const check = () => {
              calls.assertLive(call);
              if (lifetime.signal.aborted) throw withdrawn();
            };
            handle = {
              account: dispatch.account,
              scopes: dispatch.scopes,
              enabledOperations: dispatch.enabledOperations,
              ...(dispatch.secret
                ? {
                    secret: async () => {
                      check();
                      try {
                        const value = await dispatch.secret!();
                        check();
                        return value;
                      } catch (error) {
                        throw refusal(error, started);
                      }
                    }
                  }
                : {}),
              fetch: async (input, init) => {
                check();
                const request = new Request(input, init);
                return dispatch.fetch(request, {
                  signal: AbortSignal.any([request.signal, lifetime.signal])
                });
              },
              close: () => lifetime.abort(),
              markEffectStarted: () => {
                check();
                dispatch.markEffectStarted();
                markEffectStarted();
              }
            };
          } else {
            if (
              (principal.kind !== 'local-owner' && principal.kind !== 'account') ||
              (source.origin !== 'job' && source.origin !== 'user')
            )
              throw denied();
            if (source.origin === 'job' && !ref) throw required();
            if (job && ref && job.digest !== accountDigest(permission, ref)) throw withdrawn();
            const usable = ref ? [ref] : (await accounts(call, provider)).filter((a) => a.usable);
            if (usable.length !== 1 || !usable[0]) throw required();
            handle = await lane.open({
              ...base,
              principal,
              origin: source.origin,
              ...usable[0],
              operationVersion: op.version,
              key: 'key' in call ? String(call.key) : call.id
            });
            if (job && write) {
              try {
                await job.prepareWrite();
              } catch (error) {
                handle.close();
                throw error;
              }
            }
            if (source.origin === 'user' && permission.job) {
              const permissions = approved.get(call) ?? new Set<string>();
              permissions.add(accountDigest(permission, handle.account));
              approved.set(call, permissions);
            }
          }
          try {
            calls.onSettled(call, handle.close);
          } catch (error) {
            handle.close();
            throw error;
          }
          return Object.freeze({
            ...handle,
            fetch: async (input: string | URL | Request, init?: RequestInit) => {
              try {
                calls.assertLive(call);
                return await handle.fetch(input, init);
              } catch (error) {
                const failure = refusal(error, started);
                if (failure.code === 'outcome_unknown') job?.uncertain(failure);
                throw failure;
              }
            }
          });
        } catch (error) {
          throw refusal(error, started);
        }
      }
    };
  }
}
