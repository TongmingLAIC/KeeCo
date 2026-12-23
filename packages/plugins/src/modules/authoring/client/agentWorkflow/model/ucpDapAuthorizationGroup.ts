import type {
  ControlEdge,
  WorkflowNodeSpec,
  WorkflowSpec
} from '@keeco/contracts/graph-definition';
import type { AuthorizationGroup, EditorDocument } from '@keeco/shared/api/types/agentLifecycle';

import type { UCPDAPAuthorizationRecipe } from './ucpDapAuthorizationRecipe';
import { UCP_DAP_PLUGIN_BINDING_ID } from './ucpDapAuthorizationRecipe';

export const UCP_DAP_AUTHORIZATION_GROUP_KIND = 'ucp_dap_authorization' as const;

export function authorizationGroupID(entryNodeId: string) {
  return `authorization-group:${entryNodeId}`;
}

export function createUCPDAPAuthorizationGroup(
  recipe: UCPDAPAuthorizationRecipe,
  position: { x: number; y: number }
): AuthorizationGroup {
  return {
    id: authorizationGroupID(recipe.entryNodeId),
    kind: UCP_DAP_AUTHORIZATION_GROUP_KIND,
    nodeIds: recipe.nodes.map(({ id }) => id),
    entryNodeId: recipe.entryNodeId,
    exitNodeId: recipe.exitNodeId,
    x: position.x,
    y: position.y
  };
}

export function authorizationGroups(
  editor: EditorDocument,
  spec: WorkflowSpec
): AuthorizationGroup[] {
  const nodeIDs = new Set(spec.graph.nodes.map(({ id }) => id));
  return (editor.nodeGroups ?? []).filter(
    (group) =>
      group.kind === UCP_DAP_AUTHORIZATION_GROUP_KIND &&
      nodeIDs.has(group.entryNodeId) &&
      nodeIDs.has(group.exitNodeId) &&
      group.nodeIds.length > 0 &&
      group.nodeIds.every((nodeId) => nodeIDs.has(nodeId))
  );
}

export function isAuthorizationGroupCollapsed(group: AuthorizationGroup, editor: EditorDocument) {
  return editor.collapsedGroupIds.includes(group.id);
}

export function authorizationGroupForEntry(
  editor: EditorDocument,
  spec: WorkflowSpec
): ReadonlyMap<string, AuthorizationGroup> {
  return new Map(authorizationGroups(editor, spec).map((group) => [group.entryNodeId, group]));
}

export function authorizationGroupForNode(
  editor: EditorDocument,
  spec: WorkflowSpec,
  nodeId: string
) {
  return authorizationGroups(editor, spec).find((group) => group.nodeIds.includes(nodeId));
}

export function authorizationGroupDeletionNodeIDs(
  editor: EditorDocument,
  spec: WorkflowSpec,
  nodeId: string
): string[] {
  return authorizationGroupForNode(editor, spec, nodeId)?.nodeIds ?? [nodeId];
}

/** Reconnects the external serial boundary after deleting a complete group. */
export function authorizationGroupReconnectEdge(
  spec: WorkflowSpec,
  group: AuthorizationGroup
): ControlEdge | undefined {
  const members = groupMemberNodeIDs(group);
  const incoming = spec.graph.controlEdges.filter(
    ({ from, to }) => !members.has(from.nodeId) && to.nodeId === group.entryNodeId
  );
  const outgoing = spec.graph.controlEdges.filter(
    ({ from, to }) => from.nodeId === group.exitNodeId && !members.has(to.nodeId)
  );
  if (incoming.length !== 1 || outgoing.length !== 1) return undefined;
  return {
    from: structuredClone(incoming[0]!.from),
    to: structuredClone(outgoing[0]!.to)
  };
}

export function updateAuthorizationGroupCollapse(
  editor: EditorDocument,
  groupID: string,
  collapsed: boolean
): EditorDocument {
  const collapsedGroupIds = new Set(editor.collapsedGroupIds);
  if (collapsed) collapsedGroupIds.add(groupID);
  else collapsedGroupIds.delete(groupID);
  return { ...editor, collapsedGroupIds: [...collapsedGroupIds] };
}

export function appendAuthorizationGroup(
  editor: EditorDocument,
  group: AuthorizationGroup
): EditorDocument {
  return {
    ...editor,
    nodeGroups: [...(editor.nodeGroups ?? []).filter(({ id }) => id !== group.id), group],
    collapsedGroupIds: [...new Set([...editor.collapsedGroupIds, group.id])]
  };
}

export function groupMemberNodeIDs(group: AuthorizationGroup) {
  return new Set(group.nodeIds);
}

/**
 * Recognizes the generated authorization recipe without relying on its node
 * IDs. This deliberately requires the whole safety topology before allowing
 * a historical graph to be folded into a single editor card.
 */
export function recognizeUCPDAPAuthorizationGroup(
  spec: WorkflowSpec,
  entryNodeId: string,
  position: { x: number; y: number }
): AuthorizationGroup | undefined {
  const nodeByID = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  const entry = nodeByID.get(entryNodeId);
  if (
    !entry ||
    entry.kind !== 'PluginCall' ||
    entry.config.pluginCall?.pluginBindingId !== UCP_DAP_PLUGIN_BINDING_ID ||
    entry.config.pluginCall?.operation !== 'history_prepare'
  ) {
    return undefined;
  }

  const nextNode = (fromNodeId: string, fromPort: string) => {
    const matches = spec.graph.controlEdges.filter(
      (edge) => edge.from.nodeId === fromNodeId && edge.from.port === fromPort
    );
    return matches.length === 1 ? nodeByID.get(matches[0]!.to.nodeId) : undefined;
  };
  const condition = nextNode(entry.id, 'success');
  if (!condition || condition.kind !== 'Condition') return undefined;

  const allowedExecute = nextNode(condition.id, 'allowed');
  const approval = nextNode(condition.id, 'approval_required');
  const denied = nextNode(condition.id, 'denied');
  if (
    !isUCPDAPExecuteNode(allowedExecute) ||
    !approval ||
    approval.kind !== 'HumanApproval' ||
    !denied ||
    denied.kind !== 'Transform'
  ) {
    return undefined;
  }
  if (!allowedExecute) return undefined;

  const approvedExecute = nextNode(approval.id, 'success');
  const approvalTimeoutDenied = nextNode(approval.id, 'timeout');
  if (
    !isUCPDAPExecuteNode(approvedExecute) ||
    !approvalTimeoutDenied ||
    approvalTimeoutDenied.kind !== 'Transform'
  ) {
    return undefined;
  }
  if (!approvedExecute) return undefined;

  const approvalJoinFromSuccess = nextNode(approvedExecute.id, 'success');
  const approvalJoinFromTimeout = nextNode(approvalTimeoutDenied.id, 'success');
  if (
    !approvalJoinFromSuccess ||
    approvalJoinFromSuccess.id !== approvalJoinFromTimeout?.id ||
    approvalJoinFromSuccess.kind !== 'Join'
  ) {
    return undefined;
  }

  const resultJoinFromAllowed = nextNode(allowedExecute.id, 'success');
  const resultJoinFromApproval = nextNode(approvalJoinFromSuccess.id, 'success');
  const resultJoinFromDenied = nextNode(denied.id, 'success');
  if (
    !resultJoinFromAllowed ||
    resultJoinFromAllowed.id !== resultJoinFromApproval?.id ||
    resultJoinFromAllowed.id !== resultJoinFromDenied?.id ||
    resultJoinFromAllowed.kind !== 'Join'
  ) {
    return undefined;
  }

  const nodeIds = [
    entry.id,
    condition.id,
    allowedExecute.id,
    approval.id,
    approvedExecute.id,
    approvalTimeoutDenied.id,
    approvalJoinFromSuccess.id,
    denied.id,
    resultJoinFromAllowed.id
  ];
  if (new Set(nodeIds).size !== 9) return undefined;
  return {
    id: authorizationGroupID(entry.id),
    kind: UCP_DAP_AUTHORIZATION_GROUP_KIND,
    nodeIds,
    entryNodeId: entry.id,
    exitNodeId: resultJoinFromAllowed.id,
    x: position.x,
    y: position.y
  };
}

function isUCPDAPExecuteNode(node: WorkflowNodeSpec | undefined) {
  return Boolean(
    node &&
    node.kind === 'PluginCall' &&
    node.config.pluginCall?.pluginBindingId === UCP_DAP_PLUGIN_BINDING_ID &&
    node.config.pluginCall?.operation === 'history_execute'
  );
}

/**
 * Converts a semantic subcanvas scope into its collapsed canvas scope. A root
 * canvas also supplies a visible-node set, so checking for the set's presence
 * is not enough to decide whether authorization groups should be projected.
 */
export function collapsedAuthorizationVisibleNodeIDs(
  visibleNodeIds: ReadonlySet<string> | undefined,
  groups: readonly AuthorizationGroup[]
): ReadonlySet<string> | undefined {
  if (!visibleNodeIds || groups.length === 0) return visibleNodeIds;

  const result = new Set(visibleNodeIds);
  for (const group of groups) {
    if (!group.nodeIds.some((nodeId) => visibleNodeIds.has(nodeId))) continue;
    group.nodeIds.forEach((nodeId) => result.delete(nodeId));
    result.add(group.entryNodeId);
  }
  return result;
}

export function isAuthorizationEntryNode(
  node: WorkflowNodeSpec,
  group: AuthorizationGroup | undefined
) {
  return Boolean(group && group.entryNodeId === node.id && node.kind === 'PluginCall');
}

/**
 * Collapsed groups are a canvas projection, not a workflow rewrite. The entry
 * PluginCall becomes the card and outgoing edges are visually sourced
 * from it, although canonical execution still leaves through the result Join.
 */
export function projectCollapsedAuthorizationGroups(
  spec: WorkflowSpec,
  editor: EditorDocument
): { spec: WorkflowSpec; editor: EditorDocument; collapsedGroups: AuthorizationGroup[] } {
  const collapsedGroups = authorizationGroups(editor, spec).filter((group) =>
    isAuthorizationGroupCollapsed(group, editor)
  );
  if (collapsedGroups.length === 0) return { spec, editor, collapsedGroups };

  const memberToGroup = new Map<string, AuthorizationGroup>();
  collapsedGroups.forEach((group) => {
    group.nodeIds.forEach((nodeId) => memberToGroup.set(nodeId, group));
  });
  const visibleNodes = spec.graph.nodes.filter((node) => {
    const group = memberToGroup.get(node.id);
    return !group || group.entryNodeId === node.id;
  });
  const projectedEdges: ControlEdge[] = [];
  for (const edge of spec.graph.controlEdges) {
    const fromGroup = memberToGroup.get(edge.from.nodeId);
    const toGroup = memberToGroup.get(edge.to.nodeId);
    if (!fromGroup && !toGroup) {
      projectedEdges.push(structuredClone(edge));
      continue;
    }
    if (toGroup && edge.to.nodeId === toGroup.entryNodeId && !fromGroup) {
      projectedEdges.push(structuredClone(edge));
      continue;
    }
    if (fromGroup && edge.from.nodeId === fromGroup.exitNodeId && !toGroup) {
      projectedEdges.push({
        from: { ...edge.from, nodeId: fromGroup.entryNodeId },
        to: structuredClone(edge.to)
      });
    }
  }
  const collapsedByEntry = new Map(collapsedGroups.map((group) => [group.entryNodeId, group]));
  return {
    spec: {
      ...spec,
      graph: { ...spec.graph, nodes: visibleNodes, controlEdges: projectedEdges }
    },
    editor: {
      ...editor,
      nodeViews: editor.nodeViews.map((view) => {
        const group = collapsedByEntry.get(view.nodeId);
        return group ? { ...view, x: group.x, y: group.y } : view;
      })
    },
    collapsedGroups
  };
}

/**
 * Converts a line selected on a collapsed authorization card back to its
 * canonical execution boundary. The card visually owns the exit line, while
 * the result Join remains the real source in the workflow specification.
 */
export function restoreCollapsedAuthorizationControlEdge(
  canonical: WorkflowSpec,
  editor: EditorDocument,
  edge: ControlEdge
): ControlEdge {
  const group = authorizationGroups(editor, canonical).find(
    (candidate) =>
      isAuthorizationGroupCollapsed(candidate, editor) && edge.from.nodeId === candidate.entryNodeId
  );
  if (!group) return structuredClone(edge);
  return {
    ...structuredClone(edge),
    from: { ...edge.from, nodeId: group.exitNodeId }
  };
}

/** Replaces only the visible boundary of collapsed groups after a canvas edit. */
export function restoreCollapsedAuthorizationProjection(
  canonical: WorkflowSpec,
  editor: EditorDocument,
  projected: WorkflowSpec,
  projectedEditor: EditorDocument
): { spec: WorkflowSpec; editor: EditorDocument } {
  const collapsedGroups = authorizationGroups(editor, canonical).filter((group) =>
    isAuthorizationGroupCollapsed(group, editor)
  );
  if (collapsedGroups.length === 0) return { spec: projected, editor: projectedEditor };

  const memberToGroup = new Map<string, AuthorizationGroup>();
  collapsedGroups.forEach((group) =>
    group.nodeIds.forEach((nodeId) => memberToGroup.set(nodeId, group))
  );
  const projectedNodeByID = new Map(projected.graph.nodes.map((node) => [node.id, node]));
  const nodes = canonical.graph.nodes.map((node) => {
    const group = memberToGroup.get(node.id);
    if (!group || node.id !== group.entryNodeId) {
      return group
        ? structuredClone(node)
        : structuredClone(projectedNodeByID.get(node.id) ?? node);
    }
    return structuredClone(projectedNodeByID.get(node.id) ?? node);
  });

  const internalEdges = canonical.graph.controlEdges.filter(({ from, to }) => {
    const fromGroup = memberToGroup.get(from.nodeId);
    const toGroup = memberToGroup.get(to.nodeId);
    return Boolean(fromGroup && toGroup && fromGroup.id === toGroup.id);
  });
  const restoredBoundaryEdges = projected.graph.controlEdges.map((edge) =>
    restoreCollapsedAuthorizationControlEdge(canonical, editor, edge)
  );
  const projectedViews = new Map(projectedEditor.nodeViews.map((view) => [view.nodeId, view]));
  const collapsedByEntry = new Map(collapsedGroups.map((group) => [group.entryNodeId, group]));
  const nodeGroups = (editor.nodeGroups ?? []).map((group) => {
    const visibleView = projectedViews.get(group.entryNodeId);
    return visibleView && collapsedByEntry.has(group.entryNodeId)
      ? { ...group, x: visibleView.x, y: visibleView.y }
      : group;
  });
  const viewsByID = new Map(projectedEditor.nodeViews.map((view) => [view.nodeId, view]));
  const nodeViews = editor.nodeViews.map((view) => {
    const memberGroup = memberToGroup.get(view.nodeId);
    if (memberGroup && view.nodeId !== memberGroup.entryNodeId) return structuredClone(view);
    return structuredClone(viewsByID.get(view.nodeId) ?? view);
  });
  return {
    spec: {
      ...canonical,
      graph: {
        ...canonical.graph,
        nodes,
        controlEdges: [...internalEdges, ...restoredBoundaryEdges]
      }
    },
    editor: { ...projectedEditor, nodeGroups, nodeViews }
  };
}
