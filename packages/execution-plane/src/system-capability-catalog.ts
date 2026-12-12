import { localizedAssetField } from '@keeco/contracts';
import { operationRisk, type OperationRisk } from '@keeco/plugins/permission-control';

import type { AssetLocalization } from '@keeco/contracts';
import {
  mcpVariants,
  matchesMcpBinding,
  type McpInstallationScope
} from './harness/mcp-tool-selection.js';
import type { AccountWorkContext } from '@keeco/identity';
import type { ExecutionBinding } from '@keeco/agent-runtime';
import type { ConnectorToolDescriptor } from '@keeco/connections';
import { capabilityPresentation, capabilityLocalization } from './capability-presentation.js';
import { builtinCapabilityProvider } from './capability-plugins.js';
import { nativeToolParameters } from './harness/tool-parameters.js';
import type { CapabilityProvider, ToolDefinition } from '@keeco/harness/runtime/tools';

export interface SystemCapability extends Omit<AssetLocalization, 'description'> {
  id: string;
  taskReadScope?: NonNullable<ToolDefinition['taskReadScope']>;
  effects?: NonNullable<ToolDefinition['effects']>;
  provider?: CapabilityProvider;
  title: string;
  description?: import('@keeco/contracts').AssetText | undefined;
  domain: string;
  capability: string;
  operation?: string;
  tenantId?: string;
  instances?: readonly {
    scope: McpInstallationScope;
    schema: Record<string, unknown>;
    description: string;
    sideEffect?: 'none' | 'idempotent' | 'external-unknown';
  }[];
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
  risk?: OperationRisk;
  schema: Record<string, unknown>;
  registered: boolean;
  unavailableReason?: string;
}
/** An optional ID requests only that current capability; sources may return a
 * superset for compatibility. Consumers still select the exact ID. */
export type SystemCapabilitySource = (id?: string) => readonly SystemCapability[];

function domainOf(id: string, provider?: string): string {
  if (/^agenda\.events\./.test(id)) return '日程';
  if (provider === '会话管理') return '会话管理';
  if (/^(agent_creator|agent_optimize|agent-authoring|agent\.catalog)/.test(id)) return '智能体';
  if (/^(skill|skills-admin)/.test(id)) return '技能';
  if (/^workflow/.test(id)) return '工作流';
  if (/^browser\./.test(id)) return '浏览器';
  if (/^computer\./.test(id)) return '计算机';
  if (/office/.test(id)) return '办公文档';
  if (/^(workspace\.files|project\.files|files\.)/.test(id)) return '文件';
  if (/^(project\.process|shell)\./.test(id)) return '命令';
  if (/^project/.test(id)) return '项目';
  if (/^knowledge/.test(id)) return '知识';
  if (/^organization/.test(id)) return '通讯录';
  if (/^memory/.test(id)) return '记忆';
  if (/^web/.test(id)) return '网页';
  if (/automation/.test(id)) return '自动化';
  if (/research/i.test(id) || provider === 'Research') return '研究';
  if (/^mcp\./.test(id)) return '已安装 MCP';
  return provider ?? '会话与协作';
}

/** Projection of registrations, never a second executable registry. Disposing a
 * registration immediately removes its catalogue entry. No process-global state. */
export type CatalogToolDefinition = Pick<
  ToolDefinition,
  | 'name'
  | 'description'
  | 'parameters'
  | 'display'
  | 'capabilityProvider'
  | 'executionPin'
  | 'taskReadScope'
  | 'effects'
  | 'catalogScope'
  | 'sideEffect'
>;

export class SystemCapabilityCatalog {
  private readonly registrations = new Map<object, readonly SystemCapability[]>();
  constructor(
    private readonly runtimeTools?: () => readonly ToolDefinition[] | undefined,
    private readonly publicConnectors?: () => readonly ConnectorToolDescriptor[]
  ) {}

  private project(tool: CatalogToolDefinition): SystemCapability {
    const provider = tool.capabilityProvider ?? builtinCapabilityProvider(tool);
    return {
      id: tool.name,
      registered: true,
      ...(tool.taskReadScope && provider?.kind === 'builtin' && tool.sideEffect === 'none'
        ? { taskReadScope: tool.taskReadScope }
        : {}),
      ...(tool.effects ? { effects: { ...tool.effects } } : {}),
      ...capabilityPresentation(tool.name, tool.display),
      ...capabilityLocalization(tool.name, tool.display),
      ...(provider ? { provider: { ...provider } } : {}),
      domain: domainOf(tool.name, localizedAssetField(tool.display, 'provider')),
      capability: tool.executionPin?.capability ?? tool.name,
      ...(tool.executionPin?.operation ? { operation: tool.executionPin.operation } : {}),
      ...(tool.catalogScope ? { tenantId: tool.catalogScope.tenantId } : {}),
      sideEffect: tool.sideEffect ?? 'external-unknown',
      risk: operationRisk({
        id: tool.name,
        ...(tool.executionPin?.operation ? { operation: tool.executionPin.operation } : {}),
        sideEffect: tool.sideEffect ?? 'external-unknown'
      }),
      schema: structuredClone(tool.parameters),
      ...(mcpVariants(tool)
        ? {
            instances: mcpVariants(tool)!.map(({ scope, definition }) => ({
              scope: structuredClone(scope),
              schema: structuredClone(definition.parameters),
              description: definition.description,
              sideEffect: definition.sideEffect ?? 'external-unknown'
            }))
          }
        : {})
    };
  }

  register(definitions: readonly CatalogToolDefinition[]): () => void {
    const token = {};
    this.registrations.set(
      token,
      definitions.map((tool) => this.project(tool))
    );
    return () => {
      this.registrations.delete(token);
    };
  }
  declareUnavailable(
    specs: readonly {
      id: string;
      description: string;
      display?: ToolDefinition['display'];
      schema: Record<string, unknown>;
      sideEffect: SystemCapability['sideEffect'];
    }[],
    reason: string
  ): () => void {
    const token = {};
    this.registrations.set(
      token,
      specs.map((spec) => {
        const provider = builtinCapabilityProvider({
          name: spec.id,
          ...(spec.display ? { display: spec.display } : {})
        });
        return {
          ...spec,
          ...(provider ? { provider } : {}),
          ...capabilityPresentation(spec.id, spec.display),
          domain: domainOf(spec.id),
          capability: spec.id,
          registered: false,
          unavailableReason: reason
        };
      })
    );
    return () => {
      this.registrations.delete(token);
    };
  }
  private readonly installed = new Map<string, Set<() => CatalogToolDefinition | undefined>>();
  /** Installation-owned tools live in a separate generation from the process runtime. */
  registerInstallation(name: string, read: () => CatalogToolDefinition | undefined) {
    const sources = this.installed.get(name) ?? new Set();
    sources.add(read);
    this.installed.set(name, sources);
    return () => {
      sources.delete(read);
      if (!sources.size) this.installed.delete(name);
    };
  }
  list = (id?: string): readonly SystemCapability[] => {
    const rows = new Map<string, SystemCapability>();
    const live = this.runtimeTools?.();
    // When a runtime exists it alone determines callable availability. Static
    // declarations retain disabled rows; scoped/private tools are not promoted.
    const declared = [...this.registrations.values()]
      .flat()
      .filter((entry) => id === undefined || entry.id === id)
      .map((entry) =>
        live && entry.registered
          ? {
              ...entry,
              registered: false,
              unavailableReason: '提供这项能力的插件尚未加载或已停止。'
            }
          : entry
      );
    const entries = [
      ...declared,
      // Connector handlers live in individual Run scopes. Project the public host
      // registry for permission checks without registering a global executable.
      ...((!id || id.startsWith('connector.')) && this.publicConnectors
        ? this.publicConnectors()
            .filter((tool) => id === undefined || tool.id === id)
            .map((tool) =>
              this.project({
                name: tool.id,
                description: tool.description ?? tool.title,
                display: {
                  provider: tool.providerTitle,
                  operation: tool.title,
                  summary: tool.description ?? tool.title
                },
                parameters: nativeToolParameters(tool.inputSchema, {
                  capability: tool.id,
                  operations: [tool.operationId]
                }),
                sideEffect: tool.sideEffect
              })
            )
        : []),
      ...[...(id === undefined ? this.installed.values() : [this.installed.get(id) ?? []])].flatMap(
        (sources) =>
          [...sources].flatMap((read) => {
            const tool = read();
            return tool?.catalogScope ? [this.project(tool)] : [];
          })
      ),
      ...(live
        ?.filter((tool) => tool.executionPin && (id === undefined || tool.name === id))
        .map((tool) => this.project(tool)) ?? [])
    ];
    for (const entry of entries) {
      // Ambiguous registrations are not an authority to call or grant anything.
      const previous = rows.get(entry.id);
      if (previous?.registered && !entry.registered) continue;
      if (
        previous?.registered &&
        entry.registered &&
        JSON.stringify(previous) !== JSON.stringify(entry)
      )
        throw new Error(`system_capability_conflict:${entry.id}`);
      rows.set(entry.id, entry);
    }
    return [...rows.values()].sort(
      (a, b) => a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id)
    );
  };
}

/** Collapse accessible instances into one user-facing operation, without exposing
 * another user's connection, schema or description. Account participation owns
 * the user-to-tenant identity mapping; MCP owns the activated connection scope. */
export function capabilityForContexts<
  T extends {
    tenantId?: string | undefined;
    instances?: SystemCapability['instances'];
    schema?: unknown;
  }
>(definition: T, contexts: readonly Pick<AccountWorkContext, 'id' | 'tenantId'>[]): T | undefined {
  if (!definition.instances)
    return !definition.tenantId || contexts.some((c) => c.tenantId === definition.tenantId)
      ? definition
      : undefined;
  const instances = definition.instances.filter(({ scope }) =>
    contexts.some(
      (c) =>
        c.tenantId === scope.tenantId &&
        scope.principal?.subjectKind === 'user' &&
        scope.principal.subjectId === c.id
    )
  );
  if (!instances.length) return undefined;
  const schemas = [...new Map(instances.map((i) => [JSON.stringify(i.schema), i.schema])).values()];
  return {
    ...definition,
    instances,
    tenantId: instances.every((i) => i.scope.tenantId === instances[0]!.scope.tenantId)
      ? instances[0]!.scope.tenantId
      : undefined,
    schema: schemas.length === 1 ? schemas[0] : { anyOf: schemas },
    description: instances[0]!.description,
    sideEffect: instances.every((i) => i.sideEffect === 'none') ? 'none' : 'external-unknown',
    risk: instances.every((i) => i.sideEffect === 'none') ? 'read' : 'unknown'
  };
}
export function capabilityForBinding<
  T extends { capability: string; operation?: string; instances?: SystemCapability['instances'] }
>(definition: T, binding: ExecutionBinding | null | undefined): T | undefined {
  if (!definition.instances) return definition;
  const instances = definition.instances.filter((i) =>
    matchesMcpBinding(i.scope, definition.capability, definition.operation, binding)
  );
  if (
    !instances.length ||
    instances.some(
      (i) =>
        JSON.stringify(i.schema) !== JSON.stringify(instances[0]!.schema) ||
        i.sideEffect !== instances[0]!.sideEffect
    )
  )
    return undefined;
  return {
    ...definition,
    instances,
    tenantId: instances[0]!.scope.tenantId,
    schema: instances[0]!.schema,
    description: instances[0]!.description,
    sideEffect: instances[0]!.sideEffect ?? 'external-unknown',
    risk: instances[0]!.sideEffect === 'none' ? 'read' : 'unknown'
  };
}
