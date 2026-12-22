import type { AppStoreItem, AppStoreVersion, SessionCatalogDetail } from '@keeco/contracts';
import { NATIVE_NODE_KINDS, SCHEMA_TYPES } from '@keeco/contracts/graph-definition';
import type { AgentSpec, WorkflowSpec } from '@keeco/plugins/agents';

export function labels(values: readonly string[], limit = 32) {
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) result.add(value.trim().slice(0, 160));
    if (result.size === limit) break;
  }
  return [...result];
}

export function storeDetail(item: AppStoreItem, version: AppStoreVersion): SessionCatalogDetail {
  return {
    publisher: item.publisherName,
    version: version.label,
    capabilities: labels(version.manifest.capabilities.map((capability) => capability.name)),
    permissions: labels(version.manifest.permissions)
  };
}

const schemaTypes = new Set<string>(SCHEMA_TYPES);
function typeOfSchema(schema: unknown) {
  if (!schema || typeof schema !== 'object' || !('type' in schema)) return;
  if (typeof schema.type === 'string' && schemaTypes.has(schema.type)) return schema.type;
}

// Only top-level interface fields are public. Never serialize schema defaults, examples,
// expressions, node configuration, prompts or the values used to invoke a resource.
function fields(spec: AgentSpec | WorkflowSpec, ref: string): string[] {
  if (!ref) return [];
  const name = ref.replace(/^#\/schemas\//, '');
  const schema = spec.graph.schemas.find((entry) => entry.name === name)?.schema;
  const type = typeOfSchema(schema);
  if (type !== 'object' || !schema || typeof schema !== 'object' || !('properties' in schema))
    return type ? [type] : [];
  const { properties } = schema;
  if (!properties || typeof properties !== 'object') return [type];
  const declared = Array.isArray(properties)
    ? properties
    : Object.entries(properties)
        .slice(0, 32)
        .map(([name, schema]) => ({ name, schema }));
  const fields: string[] = [];
  for (const field of declared) {
    if (
      !field ||
      typeof field.name !== 'string' ||
      !/^[\p{L}_][\p{L}\p{N}_.-]{0,63}$/u.test(field.name)
    )
      continue;
    const fieldType = typeOfSchema(field.schema);
    if (fieldType) fields.push(field.name + ': ' + fieldType);
    if (fields.length === 32) break;
  }
  return fields.length ? fields : [type];
}

export function definitionDetail(spec: AgentSpec | WorkflowSpec): SessionCatalogDetail {
  const { networkPolicy, deploymentTarget } = spec.executionRequirements;
  return {
    tags: labels(spec.metadata.tags),
    networkPolicy,
    ...(deploymentTarget ? { deploymentTarget } : {}),
    triggers: labels(spec.triggerContract.triggers.map((trigger) => trigger.kind)),
    dependencyKinds: labels(spec.dependencyRequirements.map((dep) => dep.kind)),
    inputs: fields(spec, spec.interface.inputSchemaRef),
    outputs: fields(spec, spec.interface.outputSchemaRef)
  };
}

const nodeKinds = new Set<string>(NATIVE_NODE_KINDS);

/** Cache only the immutable graph vocabulary. Visibility and the pinned revision are
 * resolved before this is called, even for a cache hit. */
export function createGraphSummary() {
  const cache = new Map<string, readonly string[]>();
  return (spec: WorkflowSpec, digest: string) => {
    const { nodes } = spec.graph;
    const cacheable = nodes.length >= 128 && /^sha256:[a-f0-9]{64}$/.test(digest);
    let kinds = cacheable ? cache.get(digest) : undefined;
    if (!kinds) {
      const visible = new Set<string>();
      for (const node of nodes) if (nodeKinds.has(node.kind)) visible.add(node.kind);
      kinds = [...visible];
      if (cacheable) {
        if (cache.size >= 64) cache.delete(cache.keys().next().value!);
        cache.set(digest, kinds);
      }
    }
    return { nodeCount: nodes.length, nodeKinds: [...kinds] };
  };
}

export interface CatalogRead {
  id: string;
  graph: ReturnType<typeof createGraphSummary>;
}
