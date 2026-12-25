import { describe, expect, it } from 'vitest';
import type { WorkflowSpec } from '@keeco/contracts/graph-definition';
import type { EditorDocument } from '@keeco/shared/api/types/agentLifecycle';

import { createInitialWorkflowSpec } from './agentDraftFactory';

import {
  applyUCPDAPAuthorizationRecipe,
  createUCPDAPAuthorizationRecipe
} from './ucpDapAuthorizationRecipe';
import {
  appendAuthorizationGroup,
  authorizationGroupDeletionNodeIDs,
  authorizationGroupReconnectEdge,
  collapsedAuthorizationVisibleNodeIDs,
  createUCPDAPAuthorizationGroup,
  projectCollapsedAuthorizationGroups,
  recognizeUCPDAPAuthorizationGroup,
  restoreCollapsedAuthorizationControlEdge,
  restoreCollapsedAuthorizationProjection,
  updateAuthorizationGroupCollapse
} from './ucpDapAuthorizationGroup';

function baseSpec(): WorkflowSpec {
  return createInitialWorkflowSpec({
    key: 'authorization-group-test',
    name: 'Authorization group test',
    goal: 'test the editor-only authorization group',
    sandbox: false
  });
}

function editor(spec: WorkflowSpec): EditorDocument {
  return {
    nodeViews: spec.graph.nodes.map((node, index) => ({
      nodeId: node.id,
      x: 80 + index * 360,
      y: 120,
      width: 320,
      height: 160
    })),
    viewport: { x: 0, y: 0, zoom: 1 },
    collapsedGroupIds: [],
    selectedElementIds: [],
    panel: { activePanel: 'node', leftCollapsed: false, rightCollapsed: false }
  };
}

describe('UCP/DAP authorization group projection', () => {
  it('collapses the full authorization subgraph into its entry card without changing canonical nodes', () => {
    const original = baseSpec();
    const recipe = createUCPDAPAuthorizationRecipe(original, {
      definitionRevisionDigest:
        'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      approverUserId: 'operator-1'
    });
    const start = original.graph.nodes.find(({ kind }) => kind === 'Start')!;
    const end = original.graph.nodes.find(({ kind }) => kind === 'End')!;
    const spec = applyUCPDAPAuthorizationRecipe(original, recipe, {
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: start.id, port: 'success' },
          to: { nodeId: recipe.entryNodeId, port: 'control' }
        },
        {
          from: { nodeId: recipe.entryNodeId, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    });
    const document = appendAuthorizationGroup(
      editor(spec),
      createUCPDAPAuthorizationGroup(recipe, { x: 440, y: 120 })
    );

    const projection = projectCollapsedAuthorizationGroups(spec, document);

    expect(spec.graph.nodes).toHaveLength(11);
    expect(projection.spec.graph.nodes.map(({ id }) => id)).toEqual([
      start.id,
      end.id,
      recipe.entryNodeId
    ]);
    expect(projection.spec.graph.controlEdges).toContainEqual({
      from: { nodeId: recipe.entryNodeId, port: 'success' },
      to: { nodeId: end.id, port: 'control' }
    });

    const visible = collapsedAuthorizationVisibleNodeIDs(
      new Set(spec.graph.nodes.map(({ id }) => id)),
      projection.collapsedGroups
    );
    expect([...visible!].sort()).toEqual([start.id, end.id, recipe.entryNodeId].sort());
    expect(authorizationGroupDeletionNodeIDs(document, spec, recipe.entryNodeId)).toEqual(
      recipe.nodes.map(({ id }) => id)
    );
    expect(authorizationGroupReconnectEdge(spec, document.nodeGroups![0]!)).toEqual({
      from: { nodeId: start.id, port: 'success' },
      to: { nodeId: end.id, port: 'control' }
    });
  });

  it('restores collapsed exit connections to the internal result Join', () => {
    const original = baseSpec();
    const recipe = createUCPDAPAuthorizationRecipe(original, {
      definitionRevisionDigest:
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      approverUserId: 'operator-1'
    });
    const start = original.graph.nodes.find(({ kind }) => kind === 'Start')!;
    const end = original.graph.nodes.find(({ kind }) => kind === 'End')!;
    const spec = applyUCPDAPAuthorizationRecipe(original, recipe, {
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: start.id, port: 'success' },
          to: { nodeId: recipe.entryNodeId, port: 'control' }
        },
        {
          from: { nodeId: recipe.entryNodeId, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    });
    const document = appendAuthorizationGroup(
      editor(spec),
      createUCPDAPAuthorizationGroup(recipe, { x: 440, y: 120 })
    );
    const projection = projectCollapsedAuthorizationGroups(spec, document);
    const restored = restoreCollapsedAuthorizationProjection(
      spec,
      document,
      projection.spec,
      projection.editor
    );

    expect(restored.spec.graph.nodes).toHaveLength(spec.graph.nodes.length);
    expect(restored.spec.graph.controlEdges).toContainEqual({
      from: { nodeId: recipe.exitNodeId, port: 'success' },
      to: { nodeId: end.id, port: 'control' }
    });
    expect(
      restored.spec.graph.controlEdges.some(
        (edge) => edge.from.nodeId === recipe.entryNodeId && edge.to.nodeId === end.id
      )
    ).toBe(false);

    const visibleExit = projection.spec.graph.controlEdges.find(
      (edge) => edge.from.nodeId === recipe.entryNodeId && edge.to.nodeId === end.id
    )!;
    expect(restoreCollapsedAuthorizationControlEdge(spec, document, visibleExit)).toEqual({
      from: { nodeId: recipe.exitNodeId, port: 'success' },
      to: { nodeId: end.id, port: 'control' }
    });
  });

  it('adds group metadata only when a legacy authorization graph is explicitly grouped', () => {
    const document = editor(baseSpec());
    expect(document.nodeGroups).toBeUndefined();
    expect(updateAuthorizationGroupCollapse(document, 'missing', true).nodeGroups).toBeUndefined();
  });

  it('recognizes only a complete legacy authorization graph without relying on node IDs', () => {
    const original = baseSpec();
    const recipe = createUCPDAPAuthorizationRecipe(original, {
      definitionRevisionDigest:
        'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      approverUserId: 'operator-1'
    });
    const spec = applyUCPDAPAuthorizationRecipe(original, recipe);

    const group = recognizeUCPDAPAuthorizationGroup(spec, recipe.entryNodeId, { x: 320, y: 180 });
    expect(group?.nodeIds).toHaveLength(9);
    expect(group?.entryNodeId).toBe(recipe.entryNodeId);
    expect(group?.exitNodeId).toBe(recipe.exitNodeId);

    const incomplete: WorkflowSpec = {
      ...spec,
      graph: {
        ...spec.graph,
        controlEdges: spec.graph.controlEdges.filter(
          (edge) =>
            !(edge.from.nodeId === recipe.entryNodeId && edge.to.nodeId === recipe.nodes[1]!.id)
        )
      }
    };
    expect(
      recognizeUCPDAPAuthorizationGroup(incomplete, recipe.entryNodeId, { x: 0, y: 0 })
    ).toBeUndefined();
  });
});
