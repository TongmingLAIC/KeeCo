import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import type { SqliteRunStore } from '@keeco/agent-runtime';
import type {
  ApplicationInvocation,
  AuthorizationRequest,
  AppStoreManifest
} from '@keeco/contracts';
import type { ConnectionInvocationService } from '@keeco/connections';
import { requireCollaboration } from './collaboration-bridge.js';
import { type PluginResourceServices } from '@keeco/plugins/composition';
import type { AuthorizationPortService } from '@keeco/identity';
import type { LocalPluginCredentialAuthority } from './plugin-credential-authority.js';
import type {
  ExternalAppContainerUse,
  ExternalAppContainers
} from './plugin-resource-external-containers.js';
import { createAppStoreAgendaCalendars } from './installed-agenda-calendar-resources.js';

const readEventsSchema = z.object({
  events: z.array(z.looseObject({ participants: z.array(z.string()).optional() }))
});

export function feishuAgendaCapabilities(manifest: AppStoreManifest): string[] {
  const operations =
    manifest.capabilities.find((entry) => entry.key === 'calendar' && entry.systemApp === 'agenda')
      ?.operations ?? [];
  return Object.entries({
    'read-events': 'agenda.events.read',
    'update-event': 'agenda.events.update',
    'delete-event': 'agenda.events.delete'
  }).flatMap(([operation, capability]) => (operations.includes(operation) ? [capability] : []));
}

/** Root assembly of the existing domain, installed source, encrypted cache and
 * original Run authorities. No synthetic run, delegated human or provider token. */
export async function localFeishuAgenda(options: {
  store: PluginResourceServices;
  credentials: LocalPluginCredentialAuthority;
  containers(): ExternalAppContainers | undefined;
  runs: Pick<SqliteRunStore, 'getRun'>;
  invocation(): ConnectionInvocationService | null;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  policy<T>(userId: string, capability: string, task: () => Promise<T>): Promise<T>;
  coordinate<T>(key: string, task: () => Promise<T>): Promise<T>;
}) {
  const bridge = requireCollaboration();
  const calendar = bridge.calendar(options.store);
  const host = calendar?.active;
  const owner = await options.owner();
  if (!host || !owner) throw new AppStoreError('app_store_host_unavailable');
  const ownerRef = { kind: 'local-owner' as const, id: owner.ownerId };
  const mapping = await options.store.catalog.findSource(
    ownerRef,
    'keeco.native-descriptions',
    'feishu',
    bridge.revision
  );
  if (!mapping) throw new AppStoreError('app_store_source_drift');
  const itemId = mapping.item.id;
  const denied = () => new AppStoreError('app_store_forbidden');
  const capabilityOf = (invocation: ApplicationInvocation) =>
    invocation.kind === 'agent' ? (invocation.context.capabilityId ?? '') : 'agenda.events.read';
  const resource: AuthorizationRequest['resource'] = {
    type: 'agenda',
    id: owner.ownerId,
    scope: { tenantId: owner.tenantId, userId: owner.userId }
  };
  // A single agenda operation nests withDomain: the outer read/write wraps
  // consume, and each inner `withSource`/`verify` boundary re-enters it for the
  // same invocation. The outer `withCommitGuard` already protects the whole
  // task, so re-installing it per nested boundary just repeated the expensive
  // evaluate+assertCall round trip (a single update nested six times ≈ 55s).
  // Track the invocations whose guard is live so nested calls reuse it; the
  // owner and authorize checks still run every time so revocation stays visible.
  const liveGuards = new AsyncLocalStorage<ReadonlySet<ApplicationInvocation>>();
  async function withDomain<T>(
    invocation: ApplicationInvocation,
    task: () => Promise<T>
  ): Promise<T> {
    const current = await options.owner();
    const initiator =
      invocation.principal.kind === 'agent-run'
        ? invocation.principal.initiator
        : invocation.principal;
    if (
      !isDeepStrictEqual(current, owner) ||
      calendar?.active !== host ||
      initiator.kind !== 'local-owner' ||
      initiator.ownerId !== owner!.ownerId ||
      initiator.deviceId !== owner!.deviceId ||
      initiator.scope.tenantId !== owner!.tenantId ||
      initiator.scope.userId !== owner!.userId ||
      !['agenda.events.read', 'agenda.events.update', 'agenda.events.delete'].includes(
        capabilityOf(invocation)
      )
    )
      throw denied();
    const decision = await options.authorization.authorize({
      principal: invocation.principal,
      action: 'application.invoke',
      resource,
      context:
        invocation.kind === 'agent'
          ? invocation.context
          : { capabilityId: 'agenda.events.read', operation: 'agenda.events.read' }
    });
    if (decision.effect !== 'allow') throw denied();
    // Only the outermost call for this invocation installs the commit guard;
    // nested boundaries run inside it and skip the redundant re-install. The
    // owner check and authorize above still run every time, so a revoked owner
    // or authority is visible on the next boundary regardless of nesting.
    const guardLive =
      invocation.kind !== 'agent' || liveGuards.getStore()?.has(invocation) === true;
    if (guardLive) return options.policy(owner!.userId, capabilityOf(invocation), () => task());
    const outer = new Set(liveGuards.getStore() ?? []);
    outer.add(invocation);
    return liveGuards.run(outer, () =>
      options.policy(owner!.userId, capabilityOf(invocation), () =>
        invocation.withCommitGuard(task)
      )
    );
  }
  async function uses(
    invocation: ApplicationInvocation,
    ownerId: string
  ): Promise<ExternalAppContainerUse[]> {
    if (ownerId !== owner!.ownerId) throw denied();
    return withDomain(invocation, async () => {
      const tool =
        invocation.kind === 'agent'
          ? (await options.runs.getRun(invocation.principal.runId))?.binding?.tools.find(
              (tool) => tool.capability === invocation.context.capabilityId
            )
          : undefined;
      if (invocation.kind === 'agent' && !tool) throw denied();
      // Older Runs with no source field retain an empty external scope. Never
      // expand them to current installations or block their local-only reads.
      const pins = invocation.kind === 'agent' ? (tool!.applicationSources ?? []) : undefined;
      const selected = pins
        ? pins.filter((pin) => pin.itemId === itemId)
        : (await options.store.installations.list(ownerRef))
            .filter(
              (entry) =>
                entry.itemId === itemId &&
                entry.desiredState === 'enabled' &&
                entry.realizationState === 'ready' &&
                entry.admissionOpen
            )
            .map((entry) => ({ installationId: entry.id, revisionId: entry.effectiveRevisionId! }));
      const result: ExternalAppContainerUse[] = [];
      for (const pin of selected) {
        const facts = await host!.resolve(ownerRef, pin.installationId, pin.revisionId);
        const root = facts.plan.graph.find((node) => node.itemId === itemId);
        if (
          !root ||
          (pins &&
            !isDeepStrictEqual(pin, {
              installationId: facts.installation.id,
              revisionId: facts.revision.id,
              itemId: root.itemId,
              versionId: root.versionId,
              artifactDigest: root.artifactDigest
            }))
        )
          throw denied();
        const version = await options.store.catalog.getVersion(
          ownerRef,
          root.itemId,
          root.versionId
        );
        if (
          !version ||
          !feishuAgendaCapabilities(version.manifest).includes(capabilityOf(invocation))
        )
          throw denied();
        result.push({
          owner: ownerRef,
          installationId: facts.installation.id,
          revisionId: facts.revision.id,
          scope: facts.scope
        });
      }
      return result;
    });
  }
  return createAppStoreAgendaCalendars({
    containers: options.containers,
    uses,
    withSourceAuthority: (invocation, source, task) => {
      if (source.data.owner.kind !== 'local-owner' || source.data.owner.id !== owner.ownerId)
        throw denied();
      return withDomain(invocation, task);
    },
    coordinate: options.coordinate,
    async write(invocation, source, request, boundary) {
      if (
        invocation.kind !== 'agent' ||
        capabilityOf(invocation) !==
          (request.operation === 'update-event' ? 'agenda.events.update' : 'agenda.events.delete')
      )
        throw denied();
      const use = (await uses(invocation, owner.ownerId)).find(
        (entry) => entry.installationId === source.data.installationId
      );
      const containers = options.containers();
      const service = options.invocation();
      if (!use || !containers || !service) throw denied();
      const facts = await host.resolve(ownerRef, use.installationId, use.revisionId);
      const value = facts.plan.graph.find((node) => node.itemId === itemId)?.settings.credential;
      if (!value || typeof value !== 'object' || !('secretRef' in value)) throw denied();
      const credentialUse = { itemId, configurationKey: 'credential', secretRef: value.secretRef };
      const reference = await options.credentials.resolve(ownerRef, credentialUse);
      const operation = service.operationOf('feishu-application-calendar-write', request.operation);
      if (!operation || reference.externalIdentity?.providerId !== 'feishu') throw denied();
      const verify = async () => {
        if (options.invocation() !== service || options.containers() !== containers) throw denied();
        // Runs inside the enclosing withDomain(consume); the liveGuards dedup
        // keeps it from reinstalling the commit guard for the same invocation.
        await withDomain(invocation, async () => {});
        if (
          !isDeepStrictEqual(
            reference,
            await options.credentials.resolve(ownerRef, credentialUse)
          ) ||
          !(await containers.calendarSources(use)).some((entry) => isDeepStrictEqual(entry, source))
        )
          throw denied();
      };
      return withDomain(invocation, () =>
        options.credentials.consume(ownerRef, credentialUse, async () => {
          const result = await service.invokeInstalledApplication({
            scope: resource.scope,
            invocation,
            capability: capabilityOf(invocation),
            resource,
            connectorId: 'feishu-application-calendar-write',
            operationId: request.operation,
            operationVersion: operation.version,
            connectionId: reference.recordId,
            input: request.input,
            validateResourceAuthority: async ({ connection }) => {
              await verify();
              if (
                connection.connectionId !== reference.recordId ||
                connection.providerAppId !== source.data.providerAppId ||
                connection.externalAccountId !== source.data.externalAccountId
              )
                throw denied();
              await boundary.beforeDispatch();
            },
            // The original durable native dispatch is already in-flight before
            // this body. Egress marks only at send; no new ledger or retry exists.
            markEffectStarted: boundary.effectStarted
          });
          await verify();
          return {
            runId: invocation.principal.runId,
            callId: invocation.context.callId!,
            result: result.output
          };
        })
      );
    },
    async read(invocation, source, range, externalId) {
      if (capabilityOf(invocation) !== 'agenda.events.read') throw denied();
      const use = (await uses(invocation, owner.ownerId)).find(
        (entry) => entry.installationId === source.data.installationId
      );
      const containers = options.containers();
      const service = options.invocation();
      if (!use || !containers || !service) throw denied();
      const facts = await host.resolve(ownerRef, use.installationId, use.revisionId);
      const value = facts.plan.graph.find((node) => node.itemId === itemId)?.settings.credential;
      if (!value || typeof value !== 'object' || !('secretRef' in value)) throw denied();
      const credentialUse = { itemId, configurationKey: 'credential', secretRef: value.secretRef };
      const reference = await options.credentials.resolve(ownerRef, credentialUse);
      const operation = service.operationOf('feishu-application-calendar', 'read-events');
      if (!operation || reference.externalIdentity?.providerId !== 'feishu') throw denied();
      const verify = async () => {
        if (options.invocation() !== service || options.containers() !== containers) throw denied();
        // Runs inside the enclosing withDomain(consume); the liveGuards dedup
        // keeps it from reinstalling the commit guard for the same invocation.
        await withDomain(invocation, async () => {});
        if (
          !isDeepStrictEqual(
            reference,
            await options.credentials.resolve(ownerRef, credentialUse)
          ) ||
          !(await containers.calendarSources(use)).some((entry) => isDeepStrictEqual(entry, source))
        )
          throw denied();
      };
      return withDomain(invocation, () =>
        options.credentials.consume(ownerRef, credentialUse, async () => {
          const result = await service.invokeInstalledApplication({
            scope: resource.scope,
            invocation,
            capability: 'agenda.events.read',
            resource,
            connectorId: 'feishu-application-calendar',
            operationId: 'read-events',
            operationVersion: operation.version,
            connectionId: reference.recordId,
            input: {
              calendarId: source.calendarId,
              ...range,
              ...(externalId ? { eventId: externalId } : {})
            },
            validateResourceAuthority: async ({ connection }) => {
              await verify();
              if (
                connection.connectionId !== reference.recordId ||
                connection.providerAppId !== source.data.providerAppId ||
                connection.externalAccountId !== source.data.externalAccountId
              )
                throw denied();
            }
          });
          await verify();
          const output = readEventsSchema.safeParse(result.output);
          if (!output.success) throw new AppStoreError('app_store_host_unavailable');
          const detail = output.data.events.find((event) => event.participants);
          return {
            label: '飞书日历',
            events: output.data.events.map(({ participants: _participants, ...event }) => event),
            cancelledIds: [],
            ...(detail ? { participants: detail.participants } : {})
          };
        })
      );
    }
  });
}
