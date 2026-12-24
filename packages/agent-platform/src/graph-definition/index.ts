import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseAgentSpec, parseWorkflowSpec, SpecificationParseError } from './parser.js';
import {
  AGENT_GRAPH_SCHEMA_VERSION,
  WORKFLOW_SCHEMA_VERSION,
  type AgentSpec,
  type WorkflowSpec
} from './types.js';

export type { AgentSpec as GraphAgentSpec, WorkflowSpec as GraphWorkflowSpec } from './types.js';
export const GRAPH_AGENT_COMPILER_VERSION = 'keeco-agent-graph-canonicalizer/v1';
export const GRAPH_WORKFLOW_COMPILER_VERSION = 'keeco-workflow-graph-canonicalizer/v1';

function graphVersion(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('graph' in value)) return undefined;
  const graph = value.graph;
  return graph && typeof graph === 'object' && 'schemaVersion' in graph
    ? graph.schemaVersion
    : undefined;
}
export function isGraphAgentSpec(value: unknown): value is AgentSpec {
  return graphVersion(value) === AGENT_GRAPH_SCHEMA_VERSION;
}
export function isGraphWorkflowSpec(value: unknown): value is WorkflowSpec {
  return graphVersion(value) === WORKFLOW_SCHEMA_VERSION;
}

function definitionSchema<T>(parse: (value: unknown) => T) {
  return z.unknown().transform((value, context): T => {
    try {
      return structuredClone(parse(value));
    } catch (error) {
      if (!(error instanceof SpecificationParseError)) throw error;
      context.addIssue({
        code: 'custom',
        path: error.path.split('/').filter(Boolean),
        message: error.message
      });
      return z.NEVER;
    }
  });
}
export const graphAgentSpecSchema = definitionSchema(parseAgentSpec);
export const graphWorkflowSpecSchema = definitionSchema(parseWorkflowSpec);

/** Preserve every declared array order; do not infer that branch, fallback,
 * input or expression order is irrelevant. This is a new canonical version,
 * not the client's feedback fingerprint or the legacy backend algorithm. */
function stableJSON(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJSON).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJSON(child)}`)
    .join(',')}}`;
}
export function canonicalGraphDefinition(spec: AgentSpec | WorkflowSpec) {
  const compilerVersion = isGraphAgentSpec(spec)
    ? GRAPH_AGENT_COMPILER_VERSION
    : GRAPH_WORKFLOW_COMPILER_VERSION;
  const json = stableJSON(spec);
  const digest = `sha256:${createHash('sha256').update(`${compilerVersion}\n${json}`, 'utf8').digest('hex')}`;
  return { compilerVersion, json, digest };
}

export function validateGraphDefinition(spec: AgentSpec | WorkflowSpec) {
  try {
    if (isGraphAgentSpec(spec)) parseAgentSpec(spec);
    else parseWorkflowSpec(spec);
  } catch (error) {
    if (!(error instanceof SpecificationParseError)) throw error;
    return [
      {
        severity: 'error' as const,
        code: 'graph_definition_invalid',
        path: error.path,
        message: error.message
      }
    ];
  }
  const issues: { severity: 'error'; code: string; path: string; message: string }[] = [];
  const error = (code: string, path: string, message: string) => {
    issues.push({ severity: 'error', code, path, message });
  };
  const uniqueIds = (values: readonly { id: string }[], path: string) => {
    const ids = new Set<string>();
    values.forEach((value, index) => {
      if (ids.has(value.id))
        error('graph_duplicate_id', `${path}/${index}/id`, `duplicate id '${value.id}'`);
      ids.add(value.id);
    });
    return ids;
  };
  const nodes = uniqueIds(spec.graph.nodes, '/graph/nodes');
  if (!nodes.has(spec.graph.entryNodeId))
    error('graph_entry_missing', '/graph/entryNodeId', 'entry must reference a declared node');
  spec.graph.controlEdges.forEach((edge, index) => {
    for (const endpoint of ['from', 'to'] as const)
      if (!nodes.has(edge[endpoint].nodeId))
        error(
          'graph_edge_dangling',
          `/graph/controlEdges/${index}/${endpoint}/nodeId`,
          'edge must reference a declared node'
        );
  });
  uniqueIds(spec.dependencyRequirements, '/dependencyRequirements');
  uniqueIds(spec.pluginBindings, '/pluginBindings');
  uniqueIds(spec.stateContract.slots, '/stateContract/slots');
  uniqueIds(spec.triggerContract.triggers, '/triggerContract/triggers');
  return issues;
}
