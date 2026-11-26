import { ASSET_I18N_NAMESPACE, assetLocalization, pluginReleaseIcons } from '@keeco/contracts';
import { localizedAssetField } from '@keeco/contracts';

import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import {
  StandardPluginError,
  type StandardActor,
  type StandardPackageSupply,
  type StandardPluginService,
  type StandardResourceContext,
  type StandardResourceOwner
} from '@keeco/plugin-platform';
import {
  mountSessionCommands,
  sessionCommandDefinitions,
  sessionCommandPlugins,
  type SessionCommandPorts,
  type CommandCompactionInput
} from '@keeco/plugins/session-commands';
import type { SessionCommandDefinition } from '@keeco/contracts';
import { permissionCommandDefinition } from '@keeco/plugins/permission-control';

const hash = (value: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

/** These supplies come only from installed application code. Imports cannot supply a command owner. */
function commandSupply(definition: SessionCommandDefinition, icon?: Buffer): StandardPackageSupply {
  const manifest = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: `keeco-command-${definition.id}`,
    extensions: {
      [ASSET_I18N_NAMESPACE]: {
        i18n: assetLocalization(definition).i18n,
        ...(icon ? { icons: { root: 'icon.svg' } } : {})
      }
    },
    description: `${definition.command} · ${localizedAssetField(definition, 'description', 'zh-CN')}`,
    version: definition.version
  };
  const content = Buffer.from(JSON.stringify(manifest));
  const files = [
    ...(icon
      ? [{ path: 'icon.svg', content: icon, digest: hash(icon), mediaType: 'image/svg+xml' }]
      : []),
    { path: 'plugin.json', content, digest: hash(content), mediaType: 'application/json' }
  ];
  return {
    packageKey: `keeco-command-${definition.id}`,
    digest: hash(
      JSON.stringify({ files: files.map((file) => [file.path, file.digest]), directories: [] })
    ),
    originalVersion: definition.version,
    format: 'agent-plugins',
    originalManifest: manifest,
    components: [
      {
        id: definition.plugin,
        kind: 'session-command',
        name: definition.id,
        assetPaths: ['plugin.json'],
        descriptor: { definition }
      }
    ],
    files,
    directories: [],
    diagnostics: []
  };
}

// Both revisions execute the same trusted command. Existing installations stay pinned.
const commands = sessionCommandDefinitions
  .filter(({ id }) => id !== permissionCommandDefinition.id)
  .map((definition) => {
    const icon = readFileSync(new URL(import.meta.resolve(definition.plugin + '/icon.svg')));
    return {
      definition,
      display: { ...definition, icon: 'data:image/svg+xml;base64,' + icon.toString('base64') },
      current: commandSupply(definition, icon),
      previous: commandSupply(definition)
    };
  });
const permissionCommandIcon = readFileSync(
  new URL(import.meta.resolve(permissionCommandDefinition.plugin + '/command.svg'))
).toString('base64');

export function shippedSessionCommand(packageKey: string, digest: string) {
  return commands.find(
    ({ current, previous }) =>
      current.packageKey === packageKey && (digest === current.digest || digest === previous.digest)
  )?.display;
}

const unavailable = () => new StandardPluginError('unauthorized', 'session_command_unavailable');
type Host = Awaited<ReturnType<typeof mountSessionCommands>>;
type Row = Awaited<ReturnType<StandardPluginService['listInstallations']>>[number];

/** Uses the shared installation ledger, authorization, CAS, audit and recovery paths.
 * Cordis fibers are only the live resources of those durable installations. */
export class SessionCommandPlugins implements StandardResourceOwner {
  constructor(
    private readonly hostContext: Context,
    private readonly permissionControlReady?: (installationId: string) => boolean
  ) {
    hostContext.effect(() => () => this.close(), 'session command installations');
  }

  private service?: StandardPluginService;
  private closed = false;
  private readonly mounts = new Map<
    string,
    Promise<{ host: Host; id: string; abort: AbortController }>
  >();
  private readonly executions = new WeakMap<
    CommandCompactionInput,
    NonNullable<SessionCommandPorts['compact']>
  >();
  private readonly ready = new Set<string>();
  isOwnedReady(id: string) {
    return this.ready.has(id);
  }
  private readonly released = new Set<string>();
  private readonly preparing = new Map<string, Promise<Row[]>>();
  setService(service: StandardPluginService) {
    this.service = service;
  }
  private platform() {
    if (!this.service) throw unavailable();
    return this.service;
  }
  private definition(context: StandardResourceContext) {
    const command = commands.find(({ definition }) => definition.id === context.component.name);
    if (
      !command ||
      !shippedSessionCommand(command.current.packageKey, context.revisionDigest) ||
      !isDeepStrictEqual(context.component, command.current.components[0])
    )
      throw unavailable();
    return command.definition;
  }
  async acquire(context: StandardResourceContext) {
    const definition = this.definition(context);
    if (this.closed || this.released.has(context.acquisitionKey)) throw unavailable();
    let pending = this.mounts.get(context.acquisitionKey);
    if (!pending) {
      pending = (async () => {
        const abort = new AbortController();
        const existing = await this.platform().inspect(context.actor, context.installationId);
        const host = await mountSessionCommands(
          this.hostContext,
          {
            compact: (input) => {
              const execute = this.executions.get(input);
              if (!execute) throw unavailable();
              return execute(input);
            }
          },
          [sessionCommandPlugins[sessionCommandDefinitions.indexOf(definition)]!]
        );
        const id =
          existing.control.acquisitions.find((a) => a.key === context.acquisitionKey)?.resourceId ??
          newEntityId();
        this.ready.add(id);
        return { host, id, abort };
      })();
      this.mounts.set(context.acquisitionKey, pending);
      pending.catch(() => {
        if (this.mounts.get(context.acquisitionKey) === pending)
          this.mounts.delete(context.acquisitionKey);
      });
    }
    const mounted = await pending;
    if (this.closed || this.released.has(context.acquisitionKey)) throw unavailable();
    return { resourceId: mounted.id, acquisitionKey: context.acquisitionKey };
  }
  async release(context: StandardResourceContext) {
    this.released.add(context.acquisitionKey);
    const pending = this.mounts.get(context.acquisitionKey);
    if (pending) {
      const mounted = await pending;
      this.ready.delete(mounted.id);
      mounted.abort.abort();
      await mounted.host.dispose();
      this.mounts.delete(context.acquisitionKey);
    }
  }
  /** Seed each account once. Existing disabled/revoked installations are never re-enabled.
   * Returns the account's installation rows so callers reuse the listing that seeding already read. */
  async ensure(actor: StandardActor): Promise<Row[]> {
    const key = JSON.stringify([actor.tenantId, actor.subjectKind, actor.subjectId]);
    const existing = this.preparing.get(key);
    if (existing) return existing;
    const pending = this.seed(actor);
    this.preparing.set(key, pending);
    try {
      return await pending;
    } finally {
      this.preparing.delete(key);
    }
  }
  private async seed(actor: StandardActor): Promise<Row[]> {
    const service = this.platform();
    const rows = await service.listInstallations(actor);
    const missing = commands.filter(
      ({ current }) =>
        !rows.some(
          (row) =>
            row.revision.packageKey === current.packageKey &&
            row.installation.scopeKind === 'user' &&
            row.installation.scopeId === actor.subjectId
        )
    );
    if (!missing.length) return rows;
    const revisions = await service.listRevisions(actor);
    for (const { current: supply, previous } of missing) {
      try {
        const predecessor = revisions.some(
          (row) => row.packageKey === supply.packageKey && row.digest === previous.digest
        )
          ? previous.digest
          : null;
        const revision = await service.importPackage(
          actor,
          supply,
          `bundled:${supply.packageKey}:${supply.digest}:${predecessor ?? 'new'}`,
          predecessor
        );
        const installed = await service.install(actor, {
          packageId: revision.packageId,
          idempotencyKey: `bundled-command:${actor.subjectId}:${supply.packageKey}`,
          scopeKind: 'user',
          scopeId: actor.subjectId
        });
        // Only a newly installed default is enabled. Retried initialization cannot undo a user action.
        if (installed.controlVersion === 1 && installed.observedState === 'installed_disabled')
          await service.enable(actor, installed.id, installed.controlVersion);
      } catch (error) {
        if (!(error instanceof StandardPluginError) || error.code !== 'unauthorized') throw error;
      }
    }
    return service.listInstallations(actor);
  }
  private async rows(actor: StandardActor) {
    return (await this.ensure(actor)).filter(
      (row) =>
        row.installation.scopeKind === 'user' &&
        row.installation.scopeId === actor.subjectId &&
        !row.installation.revokedAt &&
        row.installation.desiredState === 'enabled' &&
        ['active', 'partially_active'].includes(row.installation.observedState) &&
        row.control.phase === 'idle' &&
        row.revision.components.some((c) => c.kind === 'session-command')
    );
  }
  private async context(actor: StandardActor, row: Row) {
    const component = row.revision.components.find((c) => c.kind === 'session-command')!;
    return this.platform().authorizeComponent(
      actor,
      row.installation.id,
      component.id,
      row.installation.controlVersion,
      row.revision.digest
    );
  }
  async list(actor: StandardActor) {
    const result: SessionCommandDefinition[] = [];
    for (const row of await this.rows(actor)) {
      try {
        const context = await this.context(actor, row);
        await this.acquire(context);
        const mounted = await this.mounts.get(context.acquisitionKey);
        if (!mounted) throw unavailable();
        const icon =
          pluginReleaseIcons(row.revision).root ??
          shippedSessionCommand(row.revision.packageKey, row.revision.digest)?.icon;
        result.push(
          ...mounted.host.registry.list().map((command) => (icon ? { ...command, icon } : command))
        );
      } catch (error) {
        if (!(error instanceof StandardPluginError)) throw error;
      }
    }
    if (this.permissionControlReady) {
      const service = this.platform();
      const bundles = await service.installationContext(actor, 'bundle-host');
      for (const { installation, revision } of bundles) {
        if (
          revision.packageKey !== permissionCommandDefinition.plugin ||
          !this.permissionControlReady(installation.id)
        )
          continue;
        try {
          await service.authorizeComponent(
            actor,
            installation.id,
            'host',
            installation.controlVersion,
            revision.digest
          );
          if (!this.permissionControlReady(installation.id)) continue;
          result.push({
            ...permissionCommandDefinition,
            icon: 'data:image/svg+xml;base64,' + permissionCommandIcon
          });
          break;
        } catch (error) {
          if (!(error instanceof StandardPluginError)) throw error;
        }
      }
    }
    return sessionCommandDefinitions.flatMap((d) => result.filter((r) => r.id === d.id));
  }
  /** Enabled commands without mounting a plugin: enough to route a leading command. */
  async enabled(actor: StandardActor) {
    try {
      const rows = await this.rows(actor);
      return sessionCommandDefinitions.filter((definition) =>
        rows.some((row) => row.revision.components.some((c) => c.name === definition.id))
      );
    } catch (error) {
      if (!(error instanceof StandardPluginError)) throw error;
      return [];
    }
  }
  async execute(id: string, input: CommandCompactionInput, ports: SessionCommandPorts) {
    const actor: StandardActor = {
      tenantId: input.tenantId,
      subjectId: input.userId,
      subjectKind: 'user'
    };
    const row = (await this.rows(actor)).find((r) =>
      r.revision.components.some((c) => c.name === id)
    );
    if (!row) throw unavailable();
    const context = await this.context(actor, row);
    await this.acquire(context);
    const mounted = await this.mounts.get(context.acquisitionKey);
    if (!mounted) throw unavailable();
    // Recheck after asynchronous mounting; a stale menu never authorizes a disabled command.
    await this.context(actor, row);
    if (!ports.compact || mounted.abort.signal.aborted) throw unavailable();
    const invocation = { ...input, signal: AbortSignal.any([input.signal, mounted.abort.signal]) };
    this.executions.set(invocation, ports.compact);
    try {
      return await mounted.host.registry.execute(id, invocation);
    } finally {
      this.executions.delete(invocation);
    }
  }

  async close() {
    this.closed = true;
    for (const pending of this.mounts.values()) {
      const mounted = await pending;
      this.ready.delete(mounted.id);
      mounted.abort.abort();
      await mounted.host.dispose();
    }
    this.mounts.clear();
    this.ready.clear();
  }
}
