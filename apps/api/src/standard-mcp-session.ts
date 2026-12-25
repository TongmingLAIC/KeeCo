import {
  executorSealFacts,
  type BoundTool,
  type ExecutionPrincipal,
  type ExecutionTarget
} from '@keeco/agent-runtime';
import {
  assetLocalization,
  mergeAssetLocalization,
  type SessionPluginSelection
} from '@keeco/contracts';
import type { StandardPluginService } from '@keeco/plugin-platform';
import {
  describeMcpPluginCapability,
  mcpInterfaceSchemaDigest,
  digest,
  standardMcpPluginKey,
  type InstalledMcpOwner,
  type InstalledMcpStore
} from '@keeco/protocol-mcp';
import type { MemoryConsoleStore } from './memory-library-console-store.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { CatalogInstallations } from './session-catalog/installations.js';
import { isStandaloneMcpInstallation } from './custom-mcp-connector.js';
import { standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';
import { standardPluginDisplay } from './standard-plugin-display.js';
const standardActor = (actor: { tenantId: string; userId: string }) => ({
  tenantId: actor.tenantId,
  subjectId: actor.userId,
  subjectKind: 'user' as const
});

const hash = (value: unknown) => `sha256:${digest(value)}`;
/** One session projection for both storage adapters. No package bytes are executed here. */
export class StandardMcpSession {
  constructor(
    readonly service: StandardPluginService,
    readonly owner: InstalledMcpOwner,
    readonly store: InstalledMcpStore,
    readonly target: ExecutionTarget,
    readonly workspaceId: string,
    readonly memoryConsole?: MemoryConsoleStore,
    private readonly localReady?: () => Promise<void> | undefined
  ) {}

  private async components(
    principal: Parameters<InstalledMcpOwner['componentContext']>[0],
    metadataOnly: boolean,
    installationId?: string
  ) {
    if (this.localReady) await this.localReady();
    const available = await this.owner[metadataOnly ? 'componentContext' : 'availableComponents'](
      principal,
      installationId
    );
    if (!this.localReady) return available;
    const local = this.owner.readyComponents();
    return available.filter((row) =>
      local.some(
        (current) =>
          current.installationId === row.installationId &&
          current.componentId === row.componentId &&
          current.controlVersion === row.controlVersion &&
          current.packageDigest === row.packageDigest &&
          current.tenantId === row.tenantId
      )
    );
  }

  async handles(
    actor: { tenantId: string; userId: string },
    selection: SessionPluginSelection,
    metadataOnly = false
  ) {
    if (!('installationId' in selection)) return false;
    return (
      await (metadataOnly
        ? this.service.installationContext(standardActor(actor), 'mcp-server')
        : this.service.listInstallations(standardActor(actor), 'mcp-server'))
    ).some(
      (row) =>
        row.installation.id === selection.installationId &&
        row.revision.components.some((c) => c.kind === 'mcp-server')
    );
  }
  async catalog(
    actor: { tenantId: string; userId: string },
    metadataOnly = false,
    installations?: CatalogInstallations
  ): Promise<CordisPluginDocument[]> {
    const rows = installations
      ? await installations.read(this.service, standardActor(actor), metadataOnly, 'mcp-server')
      : await this.service[metadataOnly ? 'installationContext' : 'listInstallations'](
          standardActor(actor),
          'mcp-server'
        );
    if (!rows.length) return [];
    const ready = await this.components(
      {
        tenantId: actor.tenantId,
        workspaceId: this.workspaceId,
        subjectKind: 'user',
        subjectId: actor.userId,
        source: 'http-session'
      },
      metadataOnly
    );
    const byInstallation = new Map<string, string[]>();
    for (const component of ready) {
      if (
        component.tenantId !== actor.tenantId ||
        component.principal?.subjectId !== actor.userId ||
        component.principal.subjectKind !== 'user' ||
        component.principal.workspaceId !== this.workspaceId
      )
        continue;
      const operations = byInstallation.get(component.installationId) ?? [];
      for (const tool of component.tools) operations.push(`${component.componentId}#${tool.name}`);
      byInstallation.set(component.installationId, operations);
    }
    return rows
      .filter(
        (row) =>
          row.installation.observedState !== 'tombstoned' &&
          row.revision.components.length &&
          row.revision.components.some((c) => c.kind === 'mcp-server')
      )
      .map((row) => {
        const operations = byInstallation.get(row.installation.id) ?? [];
        const available =
          ['active', 'partially_active'].includes(row.installation.observedState) &&
          row.control.phase === 'idle' &&
          operations.length > 0;
        const display = standardPluginDisplay(row.revision)
          .display as unknown as CordisPluginDocument;
        const name = isStandaloneMcpInstallation(
          row.revision.packageKey,
          row.installation.idempotencyKey
        )
          ? standardPluginCatalogEntry(row.revision, []).name
          : undefined;
        return {
          ...display,
          at:
            row.revision.manifestIndex?.at === true &&
            !row.revision.components.some((component) => component.kind === 'bundle-host'),
          ...(name && {
            product: {
              ...display.product,
              ...mergeAssetLocalization(display.product, assetLocalization({ name }))
            }
          }),
          catalogKind: 'mcp',
          sessionInstallation: {
            id: row.installation.id,
            controlVersion: row.installation.controlVersion,
            scopeKind: row.installation.scopeKind,
            desiredState: row.installation.desiredState,
            observedState: row.installation.observedState
          },
          actions: [],
          context: {
            ...display.context,
            kind: 'public',
            installation: 'installed',
            health: available ? 'available' : 'unavailable',
            admission: available ? 'session_available' : 'session_unavailable'
          },
          ...(available
            ? {
                sessionExecution: {
                  selection: {
                    installationId: row.installation.id,
                    controlVersion: row.installation.controlVersion,
                    operations
                  }
                }
              }
            : {})
        } as CordisPluginDocument;
      });
  }
  async compose(
    principal: ExecutionPrincipal,
    selection: SessionPluginSelection,
    metadataOnly = false
  ): Promise<BoundTool[]> {
    if (
      !('installationId' in selection) ||
      principal.subject.kind !== 'user' ||
      principal.workspaceId !== this.workspaceId
    )
      throw new Error('MCP session principal or selection invalid');
    const actor = {
      tenantId: principal.tenantId,
      subjectId: principal.subject.id,
      subjectKind: 'user' as const
    };
    const installationId = selection.installationId;
    const snapshot = metadataOnly
      ? (await this.service.installationContext(actor, 'mcp-server')).find(
          (row) => row.installation.id === installationId
        )
      : await this.service.inspect(actor, selection.installationId);
    if (!snapshot) throw new Error('MCP installation unavailable');
    if (
      selection.versionPolicy === 'pinned' &&
      selection.controlVersion !== snapshot.installation.controlVersion
    )
      throw new Error('MCP installation selection changed');
    selection = {
      ...selection,
      controlVersion: snapshot.installation.controlVersion,
      versionPolicy: 'pinned'
    };
    if (
      !selection.operations.length ||
      new Set(selection.operations).size !== selection.operations.length
    )
      throw new Error('MCP operations required');
    const components = (
      await this.components(
        {
          tenantId: principal.tenantId,
          workspaceId: principal.workspaceId,
          subjectKind: 'user',
          subjectId: principal.subject.id,
          source: principal.source
        },
        metadataOnly,
        selection.installationId
      )
    ).filter(
      (c) =>
        c.tenantId === actor.tenantId &&
        c.installationId === selection.installationId &&
        c.controlVersion === selection.controlVersion &&
        c.packageDigest === snapshot.revision.digest &&
        c.principal?.subjectId === actor.subjectId &&
        c.principal.subjectKind === 'user' &&
        c.principal.workspaceId === principal.workspaceId
    );
    const tools: BoundTool[] = [];
    for (const component of components) {
      const selected = component.tools.filter((t) =>
        selection.operations.includes(`${component.componentId}#${t.name}`)
      );
      if (!selected.length) continue;
      if (!metadataOnly)
        await this.service.authorizeComponent(
          actor,
          component.installationId,
          component.componentId,
          component.controlVersion,
          component.packageDigest
        );
      const approval = await this.store.transact(actor.tenantId, (state) =>
        state.approvals.find(
          (a) =>
            a.status === 'approved' &&
            a.installationId === component.installationId &&
            a.componentId === component.componentId &&
            a.packageDigest === component.packageDigest &&
            a.principal.subjectId === actor.subjectId &&
            a.principal.subjectKind === 'user' &&
            a.principal.workspaceId === principal.workspaceId
        )
      );
      if (!approval) throw new Error('MCP approval unavailable');
      const capability = `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`;
      const declaration = describeMcpPluginCapability(component);
      const schema = mcpInterfaceSchemaDigest(component.tools);
      tools.push({
        sessionPlugin: structuredClone(selection),
        capability,
        capabilityVersion: declaration.version,
        operations: selected.map((t) => t.name),
        // MCP execution is pinned by durable approval, component and owner lease;
        // a Cordis executor epoch is process-local and cannot travel to a Worker.
        ...executorSealFacts([], declaration),
        plugin: {
          installationId: component.installationId,
          installationControlVersion: component.controlVersion,
          packageKey: component.packageKey,
          packageVersion: snapshot.revision.originalVersion ?? `content:${component.packageDigest}`,
          packageDigest: component.packageDigest,
          provider: {
            kind: 'package',
            protocol: 'mcp',
            // The approval row is the authority for this direct session provider revision.
            providerRevisionId: approval.id,
            providerRevisionDigest: hash([approval.id, approval.revision]),
            definitionRevisionDigest: schema,
            interfaceSchemaDigest: schema,
            policyDigest: hash([approval.id, approval.revision, approval.tools]),
            sourceId: component.installationId,
            sourceRevisionId: component.componentId,
            sourceRevisionDigest: component.packageDigest
          }
        }
      });
    }
    const granted = components.flatMap((c) => c.tools.map((t) => `${c.componentId}#${t.name}`));
    if (selection.operations.some((op) => !granted.includes(op)) || !tools.length)
      throw new Error('MCP selected tool unavailable');
    return tools;
  }
}
