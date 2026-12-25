import { isDeepStrictEqual } from 'node:util';
import { executionValueDigest, type RunStore } from '@keeco/agent-runtime';
import { connectorAccount } from '@keeco/execution-plane';
import {
  createPublicHttpsTransport,
  type ConnectionsHost,
  type ProviderDefinition
} from '@keeco/connections';
import {
  installedPluginProviderId,
  pluginPermissionConnectorId,
  pluginPointerValue,
  providerManifestOf,
  releasePluginDeclaration,
  type DeclaredProvider,
  type PluginCapabilityPermission,
  type PluginConnectionDeclaration,
  type Principal
} from '@keeco/contracts';
import {
  StandardPluginError,
  standardInstallationInScope,
  type StandardActor,
  type StandardPluginService,
  type StandardResourceContext
} from '@keeco/plugin-platform';
import type { ToolExecution } from '@keeco/harness/runtime/tools';
import type { Context } from '@keeco/cordis';
import type { nativeInvocation } from './cordis-native-services.js';

type InvocationPrincipal = import('@keeco/agent-runtime').InvocationContext['principal'];
/** An installed resource owner implements this port. A Bundle's manifest cannot supply its own authorization decision. */
export interface BundleResourceResolver {
  authorize(principal: InvocationPrincipal, id: string, signal: AbortSignal): Promise<void>;
  request(principal: InvocationPrincipal, id: string, signal: AbortSignal): Promise<unknown>;
}
export interface BundleAccessHost {
  connections(): ConnectionsHost | undefined;
  runStore?(): Pick<RunStore, 'getRunConnectionPin' | 'bindRunConnection'> | undefined;
  resourceResolver?(resourceType: string, action: string): BundleResourceResolver | undefined;
  principalOf(runId: string): Promise<Principal | null>;
  platform(): StandardPluginService;
  withArtifactRead?<T>(
    principal: import('@keeco/agent-runtime').InvocationContext['principal'],
    id: string,
    read: () => Promise<T>
  ): Promise<T>;
  artifacts?: import('@keeco/artifacts').ArtifactService | undefined;
  isShipped(packageKey: string, digest: string): boolean;
}
function artifactReader(host: BundleAccessHost): BundleResourceResolver | undefined {
  const { artifacts, withArtifactRead } = host;
  if (!artifacts || !withArtifactRead) return;
  const owned = async (actor: InvocationPrincipal, id: string) => {
    const record = await artifacts.get(actor.tenantId, id);
    if (record.status !== 'available' || record.createdBy !== actor.subjectId)
      throw Error('plugin_resource_forbidden');
    return record;
  };
  return {
    authorize: (actor, id) =>
      withArtifactRead(actor, id, async () => {
        await owned(actor, id);
      }),
    request: (actor, id, signal) =>
      withArtifactRead(actor, id, async () => {
        const record = await owned(actor, id),
          limit = 2 * 1024 * 1024;
        if (record.sizeBytes > limit) throw Error('plugin_resource_limit');
        const { stream } = await artifacts.open(actor.tenantId, id);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          signal.throwIfAborted();
          size += chunk.length;
          if (size > limit) throw Error('plugin_resource_limit');
          chunks.push(Buffer.from(chunk));
        }
        return {
          mediaType: record.mediaType,
          contentBase64: Buffer.concat(chunks).toString('base64')
        };
      })
  };
}
export async function resolvePluginProvider(
  installationId: string,
  declaration: PluginConnectionDeclaration,
  actor: StandardActor,
  host: Pick<BundleAccessHost, 'platform' | 'isShipped'>,
  own: { packageKey: string; digest: string; portable?: boolean }
) {
  if ('endpoints' in declaration)
    return {
      id:
        host.isShipped(own.packageKey, own.digest) && !own.portable
          ? declaration.id
          : installedPluginProviderId(installationId, declaration),
      source: null,
      manifest: declaration
    };
  const [pkg, ref] = declaration.providerRef.split('#'),
    [key, version] = ref!.split('@');
  const candidates = (await host.platform().listInstallations(actor, 'bundle-host')).filter(
    (r) =>
      r.revision.packageKey === pkg &&
      r.revision.originalVersion === version &&
      r.codeApproved &&
      r.installation.observedState === 'active' &&
      standardInstallationInScope(r.installation, actor)
  );
  if (candidates.length !== 1) throw Error('plugin_provider_reference_unavailable');
  const source = candidates[0]!,
    def = releasePluginDeclaration(source.revision);
  const other = def?.specVersion === '1.1' && def.connections?.find((c) => c.id === key);
  if (!other || !('endpoints' in other)) throw Error('plugin_provider_reference_invalid');
  await host
    .platform()
    .authorizeComponent(
      actor,
      source.installation.id,
      'host',
      source.installation.controlVersion,
      source.revision.digest
    );
  const id =
    host.isShipped(source.revision.packageKey, source.revision.digest) &&
    !def.capabilities.some((c) => c.kind === 'tool')
      ? other.id
      : installedPluginProviderId(source.installation.id, other);
  return { id, source, manifest: other };
}
function oauthProvider(installation: string, d: DeclaredProvider): ProviderDefinition {
  const manifest = providerManifestOf(d);
  return {
    ...manifest,
    id: installedPluginProviderId(installation, d),
    transport: createPublicHttpsTransport(),
    redirectPolicy: 'manual',
    hooks: {
      credentialIdentityKind: ({ authMethod }) =>
        authMethod === 'client-credentials'
          ? 'app'
          : ['oauth-pkce', 'device-code'].includes(authMethod) && d.accountInfo
            ? 'user'
            : null,
      ...(d.accountInfo
        ? {
            accountInfo: async (fetch, context) => {
              const info = d.accountInfo!;
              const response = await fetch(info.url, { signal: context.signal, redirect: 'error' });
              if (!response.ok) throw Error('plugin_account_info_failed');
              const data = await response.json(),
                sub = pluginPointerValue(data, info.subject),
                label = info.label && pluginPointerValue(data, info.label);
              if (typeof sub !== 'string' || !sub) throw Error('plugin_account_subject_missing');
              return { subject: sub, label: typeof label === 'string' && label ? label : sub };
            }
          }
        : {})
    }
  };
}
function providerSettings({
  hooks: _hooks,
  transport: _transport,
  ...settings
}: ProviderDefinition) {
  return settings;
}

/** Register trusted connection machinery in the host; only the narrow request closure enters the package. */
export function declaredBundleAccess(context: StandardResourceContext, host: BundleAccessHost) {
  const declaration = releasePluginDeclaration({
    originalManifest: {},
    components: [context.component]
  });
  if (declaration?.specVersion !== '1.1') return undefined;
  type ProviderPin = { signal: AbortSignal; controlVersion: number };
  const bindings = new Map<
    string,
    {
      id: string;
      current: (actor: StandardActor, held?: ProviderPin) => Promise<ProviderPin | void>;
      exported?: { permission: PluginCapabilityPermission; effect: string | undefined }[];
    }
  >();
  const artifacts = artifactReader(host);
  const resolverFor = (p: PluginCapabilityPermission) =>
    p.resourceType === 'artifact' && p.action === 'read'
      ? artifacts
      : host.resourceResolver?.(p.resourceType, p.action);
  let active = false;
  const activate = async (ctx: Context) => {
    const connections = host.connections();
    if (declaration.connections?.length && (!connections?.auth || !connections.invocation))
      throw Error('plugin_connection_authority_unavailable');
    ctx.effect(() => () => {
      active = false;
      bindings.clear();
    });
    const registry = connections?.registry;
    for (const d of declaration.connections ?? []) {
      if (!registry || !connections) throw Error('plugin_connection_authority_unavailable');
      if ('providerRef' in d) {
        const resolve = (actor: StandardActor) =>
          resolvePluginProvider(context.installationId, d, actor, host, {
            packageKey: context.component.name,
            digest: context.revisionDigest
          });
        const { id, source, manifest } = await resolve(context.actor);
        if (!source) throw Error('plugin_provider_reference_invalid');
        const original = registry.providerOf(id);
        const registered = registry.providerSignal(id);
        if (!original || !registered) throw Error('plugin_provider_reference_unavailable');
        const settings = providerSettings(original);
        let latest = { signal: registered, controlVersion: source.installation.controlVersion };
        const sourceDeclaration = releasePluginDeclaration(source.revision);
        const exported =
          sourceDeclaration?.specVersion === '1.1'
            ? sourceDeclaration.capabilities.flatMap((cap) =>
                cap.permissions
                  .filter((p) => p.connection === d.providerRef.split('#')[1]!.split('@')[0])
                  .map((permission) => ({ permission, effect: cap.effect }))
              )
            : [];
        bindings.set(d.id, {
          id,
          exported,
          current: async (actor, held) => {
            if (!standardInstallationInScope(source.installation, actor))
              throw Error('plugin_provider_reference_unavailable');
            const pin = held ?? latest;
            try {
              await host
                .platform()
                .authorizeComponent(
                  actor,
                  source.installation.id,
                  'host',
                  pin.controlVersion,
                  source.revision.digest
                );
            } catch (error) {
              // A fresh call can follow a restart of the same approved installation. An
              // in-flight call must never switch credential owners or generations.
              if (held || !(error instanceof StandardPluginError) || error.code !== 'cas_conflict')
                throw error;
              const next = await resolve(actor);
              const definition = registry.providerOf(id);
              const signal = registry.providerSignal(id);
              if (
                !definition ||
                !signal ||
                next.id !== id ||
                next.source?.installation.id !== source.installation.id ||
                next.source.revision.packageId !== source.revision.packageId ||
                next.source.revision.digest !== source.revision.digest ||
                !isDeepStrictEqual(next.manifest, manifest) ||
                !isDeepStrictEqual(providerSettings(definition), settings)
              )
                throw Error('plugin_provider_changed', { cause: error });
              const version = next.source.installation.controlVersion;
              if (version > latest.controlVersion) latest = { signal, controlVersion: version };
              if (latest.controlVersion !== version || latest.signal !== signal)
                throw Error('plugin_provider_changed', { cause: error });
              return latest;
            }
            if (pin.signal.aborted) throw Error('plugin_provider_changed');
            return pin;
          }
        });
      } else {
        if (!d.authMethods.some((method) => registry.authMethodOf(method)))
          throw Error('plugin_auth_method_unavailable');
        const provider = oauthProvider(context.installationId, d);
        ctx.effect(() => registry.provider(provider));
        bindings.set(d.id, {
          id: provider.id,
          current: async () => {
            if (registry.providerOf(provider.id) !== provider)
              throw Error('plugin_provider_changed');
          }
        });
      }
    }
    for (const cap of declaration.capabilities) {
      if (cap.kind !== 'tool') continue;
      for (const [i, p] of cap.permissions.entries()) {
        if (!p.connection) {
          if (p.target && !resolverFor(p)) throw Error('plugin_resource_resolver_unavailable');
          continue;
        }
        const id = pluginPermissionConnectorId(
            context.installationId,
            context.revisionDigest,
            cap.id,
            i
          ),
          ref = bindings.get(p.connection);
        if (!ref || !connections || !registry) throw Error('plugin_provider_reference_invalid');
        const provider = registry.providerOf(ref.id)!;
        // A consumer may only reuse a request explicitly exported by the credential owner.
        if (
          ref.exported &&
          !ref.exported.some(({ permission: { connection: _alias, ...allowed }, effect }) => {
            const { connection: _local, ...wanted } = p;
            return effect === cap.effect && isDeepStrictEqual(allowed, wanted);
          })
        )
          throw Error('plugin_provider_permission_not_exported');
        if (
          p.scopeAlternatives?.flat().some((s) => !Object.hasOwn(provider.scopes, s)) ||
          (p.request && !provider.endpoints.origins.includes(p.request.origin))
        )
          throw Error('plugin_provider_contract_mismatch');
        // A reused provider may follow same-origin redirects. An operation tied to one
        // path requires a transport which cannot leave that path.
        if (p.request && provider.redirectPolicy !== 'manual')
          throw Error('plugin_request_redirect_policy_unavailable');
        const request = p.request;
        ctx.effect(() =>
          connections.connector({
            id,
            provider: ref.id,
            version: cap.version,
            bundlePermissionOnly: true,
            operations: [
              {
                id: 'use',
                title: cap.title,
                version: cap.version,
                effect: cap.effect,
                requiredScopes: [],
                ...(p.scopeAlternatives ? { requiredScopeAlternatives: p.scopeAlternatives } : {}),
                ...(p.identities
                  ? { credentialIdentities: p.identities as ('user' | 'app')[] }
                  : {}),
                dataClasses: [
                  ...new Set(
                    (p.scopeAlternatives ?? [])
                      .flat()
                      .flatMap((s) => provider.scopes[s]?.dataClasses ?? [])
                  )
                ],
                resourceType: id,
                inputSchema: cap.input,
                timeoutMs: 30_000
              }
            ],
            async invoke(_op, args, exec) {
              if (!request || !p.target) throw Error('plugin_request_not_declared');
              const target = pluginPointerValue(args, p.target.input);
              if (
                typeof target !== 'string' ||
                !target ||
                target === '.' ||
                target === '..' ||
                /[\\/%?#]/.test(target) ||
                [...target].some((ch) => ch.charCodeAt(0) < 32)
              )
                throw Error('plugin_target_invalid');
              const url =
                request.origin + request.path.replace('{target.id}', encodeURIComponent(target));
              const body = request.body && pluginPointerValue(args, request.body.input);
              if (request.body && body === undefined) throw Error('plugin_request_body_missing');
              if (cap.effect !== 'none') exec.markEffectStarted();
              const response = await exec.fetch(url, {
                method: request.method,
                signal: exec.signal,
                redirect: 'error',
                ...(request.body
                  ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
                  : {})
              });
              if (!response.ok) throw Error('plugin_resource_request_failed');
              if (response.status === 204) return null;
              return response.json();
            }
          })
        );
      }
    }
    active = true;
  };
  const authorize = async (
    execution: Readonly<ToolExecution>,
    scope: ReturnType<typeof nativeInvocation.getStore>
  ) => {
    if (
      !active ||
      !scope ||
      scope.installationId !== context.installationId ||
      scope.operation?.name !== execution.name ||
      scope.operation.argumentsJson !== JSON.stringify(execution.arguments)
    )
      throw Error('plugin_permission_denied');
    const invocation = scope.invocation;
    const actor = {
      tenantId: invocation.principal.tenantId,
      subjectId: invocation.principal.subjectId,
      subjectKind: invocation.principal.subjectKind
    };
    const args = JSON.parse(scope.operation.argumentsJson),
      platform = host.platform();
    const pin = {
      installationId: context.installationId,
      controlVersion: context.controlVersion,
      digest: context.revisionDigest
    };
    const check = () =>
      platform.authorizeCapabilityCall(
        actor,
        pin,
        execution.name,
        args,
        invocation.principal.workspaceId
      );
    const { capability, choices } = await check();
    const connections = host.connections()?.invocation;
    const pins = new Map<string, ProviderPin>();
    const subjects = new Map<string, string>();
    const permission = (index: number) => ({
      operation: capability.id,
      index,
      argumentsDigest: executionValueDigest(args)
    });
    const current = async (p: PluginCapabilityPermission, i: number) => {
      if (!active || scope.signal.aborted || execution.signal.aborted)
        throw Error('plugin_operation_ended');
      const ref = p.connection && bindings.get(p.connection);
      const granted = await check();
      if (!isDeepStrictEqual(granted.choices, choices)) throw Error('plugin_grant_changed');
      if (!ref) {
        if (p.connection) throw Error('plugin_connection_unavailable');
        if (p.target) {
          const id = choices[i]?.resourceId;
          const resolver = resolverFor(p);
          if (!id || !resolver) throw Error('plugin_resource_resolver_unavailable');
          await resolver.authorize(invocation.principal, id, execution.signal);
        }
        return;
      }
      const provider = await ref.current(actor, pins.get(ref.id));
      if (provider) pins.set(ref.id, provider);
      const principal = await host.principalOf(invocation.runId);
      const store = host.runStore?.();
      if (
        principal?.kind !== 'agent-run' ||
        principal.runId !== invocation.runId ||
        principal.scope.tenantId !== actor.tenantId ||
        principal.scope.userId !== actor.subjectId ||
        !connections ||
        !store ||
        !choices[i]?.connectionId
      )
        throw Error('plugin_connection_unavailable');
      const connectorId = pluginPermissionConnectorId(
          context.installationId,
          context.revisionDigest,
          capability.id,
          i
        ),
        connectionId = choices[i]!.connectionId!;
      const ready = await connections.prepare({
        principal,
        connectorId,
        operationId: 'use',
        connectionId
      });
      if (
        ready.kind !== 'ready' ||
        !ready.subject ||
        ready.selection.kind !== 'local' ||
        ready.selection.connectionId !== connectionId
      )
        throw Error('plugin_connection_authorization_required');
      const held = subjects.get(connectorId);
      if (held && held !== ready.subject) throw Error('plugin_connection_changed');
      if (!held) {
        const account = await connectorAccount(
          store,
          connections,
          invocation.runId,
          connectorId,
          context.installationId
        );
        if (account.scope.providerId !== ref.id) throw Error('plugin_provider_changed');
        await account.bindPlugin(invocation, permission(i), connectionId, ready.subject);
        subjects.set(connectorId, ready.subject);
      }
      return { principal, connectionId, connectorId };
    };
    for (const [i, p] of capability.permissions.entries()) await current(p, i);
    return async (i: number) => {
      const p = capability.permissions[i];
      if (!p) throw Error('plugin_request_not_declared');
      if (!p.connection && p.target) {
        const resolver = resolverFor(p),
          id = choices[i]?.resourceId;
        if (!resolver || !id) throw Error('plugin_resource_resolver_unavailable');
        await current(p, i);
        const result = await resolver.request(
          invocation.principal,
          id,
          AbortSignal.any([execution.signal, scope.signal])
        );
        await current(p, i);
        return result;
      }
      if (!p.request || !connections) throw Error('plugin_request_not_declared');
      const live = await current(p, i);
      if (!live) throw Error('plugin_connection_unavailable');
      const binding = await platform.componentBinding(actor, context.installationId, 'host');
      if (binding.controlVersion !== pin.controlVersion || binding.packageDigest !== pin.digest)
        throw Error('plugin_installation_changed');
      const result = await connections.invoke({
        ...live,
        scope: live.principal.scope,
        operationId: 'use',
        input: args,
        resolveBinding: async (resolve, subjectOf) => {
          const selected = await resolve();
          if (
            selected.kind !== 'local' ||
            selected.connectionId !== live.connectionId ||
            (await subjectOf(live.connectionId)) !== subjects.get(live.connectorId)
          )
            throw Error('plugin_connection_changed');
          return selected;
        },
        call: {
          callId: invocation.callId,
          runId: invocation.runId,
          attemptId: invocation.attemptId,
          generation: invocation.generation,
          operationVersion: capability.version
        },
        bundlePermission: {
          binding,
          ...permission(i)
        },
        validateResourceAuthority: async () => {
          await current(p, i);
        },
        signal: AbortSignal.any([execution.signal, scope.signal])
      });
      return result.output;
    };
  };
  return { activate, authorize, principalOf: host.principalOf };
}
