import { isDeepStrictEqual } from 'node:util';
import type { DesktopToolDisplay } from '@keeco/plugins/composition/bindings/desktop.files';
import { desktopFiles, desktopPathSearch } from './desktop-file-support.js';
import type {
  DeliverDesktopManagedFile,
  DesktopWorkspaceFile,
  DesktopFileDelivery,
  DesktopFileReceipt,
  DesktopFileRecord,
  PluginComponentBinding,
  Principal
} from '@keeco/contracts';
import { executionValueDigest } from '@keeco/agent-runtime';
import { FileError } from '@keeco/files';
import { ProjectError } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import {
  StandardPluginError,
  type SqlStandardPluginStore,
  type StandardActor
} from '@keeco/plugin-platform';
import { z } from 'zod';
import { shippedDeclaration, type Composition } from '@keeco/plugins/composition';
import { systemFactories as factories } from './desktop-file-factories.generated.js';
import { hostOperatingSystem, readHostBundle, supportsHostPlatform } from './builtin-bundles.js';
import type { LocalHostKeyChannel } from './local-entry.js';
import type { LocalPluginAdmission } from './local-plugin-authority.js';
import { PluginUnavailableError } from './plugin-errors.js';

type Action = DesktopFileDelivery['action'];
type Target = { id: string; kind: 'document' | 'attachment' | 'folder' };
type Outcome = DesktopFileRecord['status'];
export type DesktopFileAccess = <T>(send: (parts: string[]) => Promise<T>) => Promise<T>;
type WorkspaceTrace = {
  runId: string;
  sessionId: string;
  callId: string;
  target: string;
  scope: 'session-folder' | 'project';
};
type WorkspaceAccess = <T>(
  read: (file: {
    workspace: DesktopWorkspaceFile;
    parts: string[];
    version: number;
    sizeBytes: number;
    modifiedAt: string;
  }) => Promise<T>
) => Promise<T>;
type Recheck = (commit: () => Promise<DesktopFileReceipt>) => Promise<DesktopFileReceipt>;
const publicRecord = z.object({
  at: z.string().datetime(),
  installationId: z.string().nullable(),
  callId: z.string(),
  platform: z.enum(['macos', 'windows', 'linux']),
  packageKey: z.string(),
  packageVersion: z.string().nullable(),
  operation: z.enum(['file.open', 'file.reveal', 'file.share', 'file.export']),
  permission: z.enum(['files.read', 'files.list']),
  status: z.enum([
    'requested',
    'failed',
    'denied',
    'unknown',
    'opened',
    'revealed',
    'exported',
    'cancelled',
    'conflict',
    'changed'
  ])
}) satisfies z.ZodType<DesktopFileRecord>;
type Owner = { tenantId: string; userId: string; ownerId: string; deviceId: string };
type FilePlugin = {
  key: string;
  version: string | null;
  digest: string;
  admission: LocalPluginAdmission;
};

export async function mountDesktopFilePlugins(input: {
  platform: string;
  composition: Composition;
  channel: LocalHostKeyChannel | undefined;
  authority(key: string): LocalPluginAdmission;
  installationId(key: string): string | undefined;
  owner(): Promise<Owner | null>;
  store(): Pick<SqlStandardPluginStore, 'transactStandard' | 'readStandardResources'> | undefined;
}) {
  const channel = input.channel;
  if (!channel || !desktopFiles) return;
  const { action: toolAction, profile } = desktopFiles;
  const workspaceDelivery = !!channel.managedFileActions && !!channel.deliverManagedFile;
  // Older desktop channels open managed documents only. They cannot deliver workspace originals.
  const legacyOpen =
    !channel.managedFileActions &&
    !channel.deliverManagedFile &&
    channel.openManagedDocument?.bind(channel);
  const hasDelivery = workspaceDelivery || !!legacyOpen;
  if (!hasDelivery && !channel.chooseProjectDirectory) return;
  const actions = async (): Promise<Action[]> =>
    workspaceDelivery ? channel.managedFileActions!() : legacyOpen ? ['open', 'reveal'] : [];
  const deliver: DeliverDesktopManagedFile = (file, authorize) => {
    if (workspaceDelivery) return channel.deliverManagedFile!(file, authorize);
    if (!legacyOpen || file.workspace || (file.action !== 'open' && file.action !== 'reveal'))
      throw new PluginUnavailableError();
    return authorize(async () => ({
      status: await legacyOpen(file.parts, file.action === 'reveal')
    }));
  };
  const platform = hostOperatingSystem(input.platform);
  const providers = new Map<Action, FilePlugin>();
  const offerProbes = new Map<string, () => Promise<boolean>>();
  const active = new Set<FilePlugin>();
  type Provider = { plugin: FilePlugin; display: DesktopToolDisplay };
  const toolProviders = new Map<string, Provider>();
  let pathProvider: Provider | undefined;
  for (const domain of Object.keys(factories) as (keyof typeof factories)[]) {
    const bundle = await readHostBundle(domain, { deferFileDecoding: true });
    if (!supportsHostPlatform(bundle, platform)) continue;
    const { packageKey: key, originalVersion: version, digest } = bundle.supply;
    const plugin = { key, version, digest, admission: input.authority(key) };
    const { owned, tools, search } = profile(shippedDeclaration(domain));
    const canSearch = !!desktopPathSearch && !!search && !!channel.chooseProjectDirectory;
    if (!canSearch && (!hasDelivery || !owned.length)) continue;
    const available = async () =>
      canSearch || (await actions()).some((action) => owned.includes(action));
    offerProbes.set(domain, available);
    if (canSearch) {
      if (pathProvider) throw new Error('desktop_file_action_ambiguous');
      pathProvider = { plugin, display: search };
    }
    for (const action of owned) {
      if (providers.has(action)) throw new Error('desktop_file_action_ambiguous');
      providers.set(action, plugin);
    }
    for (const [id, display] of tools) {
      if (toolProviders.has(id)) throw new Error('desktop_file_action_ambiguous');
      toolProviders.set(id, { plugin, display });
    }
    await input.composition.mountAll([
      {
        name: key,
        plugin: factories[domain]({
          active: () => hasDelivery || canSearch,
          async activate() {
            active.add(plugin);
            return async () => {
              active.delete(plugin);
            };
          },
          async probe() {
            if (!(await available())) throw new PluginUnavailableError();
          }
        })
      }
    ]);
  }
  if (!providers.size && !pathProvider) return;
  const current = async (identity: Owner | null) => {
    const owner = await input.owner();
    if (
      !owner ||
      !identity ||
      owner.ownerId !== identity.ownerId ||
      owner.deviceId !== identity.deviceId ||
      owner.userId !== identity.userId ||
      owner.tenantId !== identity.tenantId
    )
      throw new FileError(403, '只有当前设备的所有者可以操作本机文件。');
    const store = input.store();
    if (!store) throw new PluginUnavailableError();
    const actor: StandardActor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user'
    };
    return { owner, actor, store };
  };
  const ownerOf = (principal: Principal | null): Owner | null =>
    principal?.kind === 'local-owner'
      ? {
          ownerId: principal.ownerId,
          deviceId: principal.deviceId,
          tenantId: principal.scope.tenantId,
          userId: principal.scope.userId
        }
      : null;
  const enabled = (provider: FilePlugin | undefined) =>
    !!provider && (active.has(provider) || !input.installationId(provider.key));
  const offered = new Set(await actions().catch(() => []));
  function supportedTool(id: string) {
    const action = toolAction(id);
    if (!action) return;
    if (
      action === 'inspect'
        ? !!channel?.chooseProjectDirectory
        : workspaceDelivery && offered.has(action)
    )
      return toolProviders.get(id);
  }

  async function admit(provider: FilePlugin, actor: StandardActor) {
    const binding = await provider.admission.resolve(actor);
    if (
      !active.has(provider) ||
      !binding ||
      binding.packageKey !== provider.key ||
      binding.packageDigest !== provider.digest
    )
      throw new PluginUnavailableError();
    return binding;
  }

  async function execute<
    T extends { status: DesktopFileReceipt['status'] | 'inspected'; version?: number }
  >(
    identity: Owner | null,
    provider: FilePlugin | undefined,
    request: {
      kind: Target['kind'] | 'workspace';
      target: string;
      operation: string;
      action: Action | 'inspect';
      trace?: WorkspaceTrace;
    },
    use: (
      guard: <R>(task: () => Promise<R>) => Promise<R>,
      send: (file: DesktopFileDelivery, access: Recheck) => Promise<DesktopFileReceipt>
    ) => Promise<T>
  ) {
    const { actor, owner, store } = await current(identity);
    if (!provider) throw new PluginUnavailableError();
    const { trace, action, operation, kind, target } = request;
    const callId = trace?.callId ?? newEntityId();
    const permission = trace
      ? 'sessions.files.read'
      : kind === 'folder'
        ? 'files.list'
        : 'files.read';
    let binding: PluginComponentBinding | null = null;
    const record = (status: Outcome | 'inspected', fileVersion?: number) =>
      store.transactStandard(
        actor.tenantId,
        (state) => {
          state.audits.push({
            id: newEntityId(),
            actorKind: actor.subjectKind,
            actorId: actor.subjectId,
            tenantId: actor.tenantId,
            action: trace ? 'desktop.workspace.file' : 'desktop.file',
            installationId: binding?.installationId ?? input.installationId(provider.key) ?? null,
            packageId: binding?.packageId ?? null,
            at: new Date().toISOString(),
            detail: {
              callId,
              deviceId: owner.deviceId,
              ownerId: owner.ownerId,
              platform,
              packageKey: provider.key,
              packageVersion: provider.version,
              packageDigest: provider.digest,
              ...(binding
                ? { resourceId: binding.resourceId, controlVersion: binding.controlVersion }
                : {}),
              ...(trace
                ? {
                    runId: trace.runId,
                    sessionId: trace.sessionId,
                    scope: trace.scope,
                    ...(fileVersion === undefined ? {} : { fileVersion }),
                    ...(trace.scope === 'project'
                      ? { projectPermission: 'projects.files.read' }
                      : {})
                  }
                : {}),
              target,
              kind,
              permission,
              operation,
              status
            }
          });
        },
        'lifecycle'
      );
    let dispatched = false;
    let result: T;
    try {
      if (action !== 'inspect' && !(await actions()).includes(action))
        throw new FileError(409, '系统当前无法执行此操作，请检查本机应用。');
      const sealed = await admit(provider, actor);
      binding = sealed;
      await record('requested');
      const guard = <R>(task: () => Promise<R>) =>
        provider.admission.withCommit(actor, sealed, task);
      // The system dialog runs outside the guarded read. Only the original installation
      // and original file may use the one-time confirmation on this control connection.
      result = await use(guard, (file, access) =>
        deliver(file, async (commit) => {
          await current(identity);
          const live = await provider.admission.resolve(actor, sealed.installationId, 'installed');
          if (
            !active.has(provider) ||
            !live ||
            live.controlVersion !== sealed.controlVersion ||
            live.resourceId !== sealed.resourceId
          )
            throw new PluginUnavailableError();
          return guard(() =>
            access(async () => {
              await provider.admission.assert(actor, sealed);
              dispatched = true;
              return commit();
            })
          );
        })
      );
    } catch (error) {
      const authorityLost =
        error instanceof StandardPluginError &&
        ['unauthorized', 'owner_unavailable', 'conflict'].includes(error.code);
      const denied =
        authorityLost ||
        error instanceof PluginUnavailableError ||
        (error instanceof ProjectError && error.code === 'project_denied') ||
        (error instanceof FileError && error.status === 403);
      const changed =
        error instanceof ProjectError && error.code === 'project_file_version_conflict';
      await record(dispatched ? 'unknown' : denied ? 'denied' : changed ? 'changed' : 'failed');
      if (dispatched)
        throw new FileError(409, '未能确认系统处理结果，请先在本机核对，避免重复操作。');
      if (authorityLost) throw new PluginUnavailableError();
      throw error;
    }
    await record(result.status, result.version);
    return {
      ...result,
      callId,
      installationId: binding.installationId,
      packageKey: provider.key,
      packageVersion: provider.version,
      platform,
      permission,
      operation
    };
  }

  const paths = pathProvider;
  return {
    hasDelivery,
    offerProbe: (domain: string) => offerProbes.get(domain),
    pathSearch: paths && {
      packageKey: paths.plugin.key,
      display: paths.display,
      enabled: () => enabled(paths.plugin),
      async read<T>(identity: Owner, task: () => Promise<T>) {
        const { actor } = await current(identity);
        const provider = paths.plugin;
        const binding = await admit(provider, actor);
        return provider.admission.withCommit(actor, binding, task);
      }
    },
    toolDisplay: (id: string) => supportedTool(id)?.display,
    canUseTool: (id: string) => enabled(supportedTool(id)?.plugin),
    async available() {
      return {
        platform,
        actions: (await actions().catch(() => [])).filter((action) =>
          enabled(providers.get(action))
        )
      };
    },
    async invoke(
      principal: Principal | null,
      entry: Target,
      action: Action,
      access: DesktopFileAccess
    ) {
      if (entry.kind === 'folder' && action !== 'reveal')
        throw new FileError(400, '此文件不支持该操作。');
      return execute(
        ownerOf(principal),
        providers.get(action),
        {
          kind: entry.kind,
          target: executionValueDigest(entry),
          operation: 'file.' + action,
          action
        },
        async (guard, send) => {
          const parts = await guard(() => access(async (parts) => parts));
          return send({ action, parts }, (commit) =>
            access(async (latest) => {
              if (!isDeepStrictEqual(latest, parts))
                throw new FileError(409, '文件位置已变化，请重新选择。');
              return commit();
            })
          );
        }
      );
    },
    async workspace(
      identity: Owner,
      operation: string,
      trace: WorkspaceTrace,
      access: WorkspaceAccess
    ) {
      const action = toolAction(operation);
      if (!action) throw new PluginUnavailableError();
      const result = await execute(
        identity,
        supportedTool(operation)?.plugin,
        {
          kind: 'workspace',
          target: trace.target,
          operation,
          action,
          trace
        },
        async (guard, send) => {
          const { workspace, parts, version, sizeBytes, modifiedAt } = await guard(() =>
            access(async (file) => file)
          );
          const metadata = { version, sizeBytes, modifiedAt };
          if (action === 'inspect') return { ...metadata, status: 'inspected' as const };
          const receipt = await send({ action, parts, workspace }, (commit) =>
            access(async (latest) => {
              if (
                !isDeepStrictEqual(latest.workspace, workspace) ||
                latest.version !== version ||
                !isDeepStrictEqual(latest.parts, parts)
              )
                return { status: 'changed' as const };
              return commit();
            })
          );
          return { ...metadata, ...receipt };
        }
      );
      return {
        ...result,
        runId: trace.runId,
        ...(trace.scope === 'project' ? { projectPermission: 'projects.files.read' } : {}),
        ...(action === 'share' ? { deliveryConfirmed: false } : {})
      };
    },
    async history(principal: Principal | null, entry: Target) {
      const { actor, owner, store } = await current(ownerOf(principal));
      const target = executionValueDigest(entry);
      const items = await store.readStandardResources(actor.tenantId, 'history', ({ audits }) => {
        const seen = new Set<string>();
        const rows: DesktopFileRecord[] = [];
        for (let i = audits.length - 1; i >= 0 && rows.length < 20; i--) {
          const row = audits[i]!;
          const detail = row.detail;
          if (
            row.action !== 'desktop.file' ||
            row.actorKind !== actor.subjectKind ||
            row.actorId !== actor.subjectId ||
            detail.deviceId !== owner.deviceId ||
            detail.ownerId !== owner.ownerId ||
            detail.target !== target ||
            typeof detail.callId !== 'string' ||
            seen.has(detail.callId)
          )
            continue;
          const result = publicRecord.safeParse({
            ...detail,
            at: row.at,
            installationId: row.installationId
          });
          if (!result.success) continue;
          seen.add(result.data.callId);
          rows.push(result.data);
        }
        return rows;
      });
      await current(ownerOf(principal));
      return { items };
    }
  };
}
export type DesktopFilePlugins = NonNullable<Awaited<ReturnType<typeof mountDesktopFilePlugins>>>;
