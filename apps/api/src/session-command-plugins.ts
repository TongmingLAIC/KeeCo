import {
  ASSET_I18N_NAMESPACE,
  assetLocalization,
  localizedAsset,
  localizedAssetTags,
  parseLeadingSessionCommand,
  pluginReleaseIcons
} from '@keeco/contracts';
import { localizedAssetField } from '@keeco/contracts';
import { parseManifest } from '@keeco/imports/manifest';
import { manifestResourceDisplay } from '@keeco/imports/manifest-assembly';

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

/** The catalog reads its copy from the command's own keeco.yaml. The definition keeps the
 * one-line text of the input menu, which also takes part in the sealed revision digest. */
function catalogCopy(definition: SessionCommandDefinition) {
  const manifest = parseManifest(
    readFileSync(
      new URL('keeco.yaml', import.meta.resolve(definition.plugin + '/icon.svg')),
      'utf8'
    )
  );
  const display = manifestResourceDisplay(manifest.resources.get(manifest.root)!.metadata);
  const text = (language: string) => localizedAsset(display, language);
  const tags = (language: string) => {
    const labels = localizedAssetTags(display, language).map((tag) => tag.label);
    return Object.fromEntries([
      ['tags.count', String(labels.length)],
      ...labels.map((label, index) => [`tags.${index}`, label])
    ]);
  };
  return {
    description: text('zh-CN').description,
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { ...text('zh-CN'), ...tags('zh-CN') },
        en: { ...text('en'), ...tags('en') }
      }
    }
  };
}

// Both revisions execute the same trusted command. Existing installations stay pinned.
const commands = sessionCommandDefinitions
  .filter(({ id }) => id !== permissionCommandDefinition.id)
  .map((definition) => {
    const icon = readFileSync(new URL(import.meta.resolve(definition.plugin + '/icon.svg')));
    return {
      definition,
      display: {
        ...definition,
        ...catalogCopy(definition),
        icon: 'data:image/svg+xml;base64,' + icon.toString('base64')
      },
      current: commandSupply(definition, icon),
      previous: commandSupply(definition)
    };
  });
const permissionCommandIcon = readFileSync(
  new URL(import.meta.resolve(permissionCommandDefinition.plugin + '/command.svg'))
).toString('base64');

type CommandComponent = StandardPackageSupply['components'][number];

/** A stored component is this command when it carries exactly the trusted behavior:
 * id, command, version and action. Name, description, translations and icon are
 * presentation, and the implementing module changed its name when the commands
 * moved; none of them changes what the command does. */
function isCommandComponent(
  component: CommandComponent | StandardResourceContext['component'],
  definition: SessionCommandDefinition
) {
  const behavior = ({
    name,
    description,
    i18n,
    icon,
    plugin,
    ...rest
  }: Partial<SessionCommandDefinition>) => rest;
  const stored = component?.descriptor?.definition as Partial<SessionCommandDefinition> | undefined;
  return (
    component?.kind === 'session-command' &&
    component.name === definition.id &&
    // The component is named after the module the sealed release recorded.
    typeof stored?.plugin === 'string' &&
    component.id === stored.plugin &&
    isDeepStrictEqual(component.assetPaths, ['plugin.json']) &&
    isDeepStrictEqual(Object.keys(component.descriptor ?? {}), ['definition']) &&
    isDeepStrictEqual(behavior(stored), behavior(definition))
  );
}

export function shippedSessionCommand(revision: {
  packageKey: string;
  digest: string;
  components: readonly CommandComponent[];
}) {
  return commands.find(
    ({ current, previous, definition }) =>
      current.packageKey === revision.packageKey &&
      // Releases that sealed another presentation of the same command stay recognized.
      (revision.digest === current.digest ||
        revision.digest === previous.digest ||
        (revision.components.length === 1 &&
          isCommandComponent(revision.components[0]!, definition)))
  )?.display;
}

/** Whether the host ships this command at all, whatever release a stored revision came from. */
export function isShippedSessionCommand(packageKey: string) {
  return commands.some(({ current }) => current.packageKey === packageKey);
}

const unavailable = () => new StandardPluginError('unauthorized', 'session_command_unavailable');
type Host = Awaited<ReturnType<typeof mountSessionCommands>>;
type Row = Awaited<ReturnType<StandardPluginService['listInstallations']>>[number];

/** Uses the shared installation ledger, authorization, CAS, audit and recovery paths.
 * Cordis fibers are only the live resources of those durable installations. */
export class SessionCommandPlugins implements StandardResourceOwner {
  constructor(
    private readonly hostContext: Context,
    private readonly permissionControlReady?: (
      installationId: string,
      row: Awaited<ReturnType<StandardPluginService['installationContext']>>[number]
    ) => boolean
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
      !shippedSessionCommand({
        packageKey: command.current.packageKey,
        digest: context.revisionDigest,
        components: [context.component as CommandComponent]
      }) ||
      !isCommandComponent(context.component, command.definition)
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
  async ensure(actor: StandardActor, id: string): Promise<Row[]> {
    const key = JSON.stringify([actor.tenantId, actor.subjectKind, actor.subjectId, id]);
    const existing = this.preparing.get(key);
    if (existing) return existing;
    const pending = this.seed(actor, id);
    this.preparing.set(key, pending);
    try {
      return await pending;
    } finally {
      this.preparing.delete(key);
    }
  }
  private async seed(actor: StandardActor, id: string): Promise<Row[]> {
    const service = this.platform();
    const rows = await service.listInstallations(actor);
    const missing = commands.filter(
      ({ current, definition }) =>
        definition.id === id &&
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
          predecessor,
          undefined,
          { channel: 'builtin' }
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
  private activeRows(actor: StandardActor, rows: Row[]) {
    return rows.filter(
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
    const rows = await this.platform().listInstallations(actor, 'session-command');
    const result: SessionCommandDefinition[] = [];
    // Missing defaults are declarations. Even a disabled or removed row overrides the default.
    for (const { definition, current, display } of commands) {
      if (
        !rows.some(
          ({ installation, revision }) =>
            revision.packageKey === current.packageKey &&
            installation.scopeKind === 'user' &&
            installation.scopeId === actor.subjectId
        )
      )
        result.push({ ...definition, icon: display.icon });
    }
    for (const row of this.activeRows(actor, rows)) {
      try {
        const definition = this.definition(await this.context(actor, row));
        const icon =
          pluginReleaseIcons(row.revision).root ?? shippedSessionCommand(row.revision)?.icon;
        result.push(icon ? { ...definition, icon } : definition);
      } catch (error) {
        if (!(error instanceof StandardPluginError)) throw error;
      }
    }
    if (this.permissionControlReady) {
      const service = this.platform();
      const bundles = await service.installationContext(actor, 'bundle-host');
      for (const row of bundles) {
        const { installation, revision } = row;
        if (
          revision.packageKey !== permissionCommandDefinition.plugin ||
          !this.permissionControlReady(installation.id, row)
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
          if (!this.permissionControlReady(installation.id, row)) continue;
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
  async enabled(actor: StandardActor, text: string) {
    const selected = commands.find(({ definition }) =>
      parseLeadingSessionCommand(text, [definition])
    );
    if (!selected) return [];
    try {
      const rows = this.activeRows(actor, await this.ensure(actor, selected.definition.id));
      const row = rows.find(({ revision }) => revision.packageKey === selected.current.packageKey);
      if (!row) return [];
      return [this.definition(await this.context(actor, row))];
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
    if (!commands.some(({ definition }) => definition.id === id)) throw unavailable();
    const row = this.activeRows(actor, await this.ensure(actor, id)).find((r) =>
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
