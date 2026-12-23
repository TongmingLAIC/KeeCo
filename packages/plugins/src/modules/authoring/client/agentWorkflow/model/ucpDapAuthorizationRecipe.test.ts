import { describe, expect, it } from 'vitest';
import { parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';
import { createInitialWorkflowSpec } from './agentDraftFactory';
import { validateWorkflowSpecDraft } from './workflowValidation';
import {
  UCP_DAP_PLUGIN_BINDING_ID,
  UCP_DAP_PLUGIN_DEPENDENCY_ID,
  UCP_DAP_OPERATIONS,
  UCP_DAP_WORKFLOW_SCHEMAS,
  applyUCPDAPAuthorizationRecipe,
  createUCPDAPAuthorizationRecipe
} from './ucpDapAuthorizationRecipe';

const digest = `sha256:${'a'.repeat(64)}`;

function emptyWorkflow() {
  return createInitialWorkflowSpec({
    key: 'authz-demo',
    name: '授权演示',
    goal: '验证 UCP/DAP 授权链路',
    sandbox: false
  });
}

describe('UCP/DAP authorization recipe', () => {
  it('builds the complete prepare, decision, approval, execute, deny and join graph', () => {
    const recipe = createUCPDAPAuthorizationRecipe(emptyWorkflow(), {
      definitionRevisionDigest: digest,
      approverUserId: 'pgXEmM7ePtqL'
    });

    expect(recipe.nodes).toHaveLength(9);
    expect(recipe.controlEdges).toHaveLength(11);
    expect(recipe.nodes.map(({ kind }) => kind)).toEqual([
      'PluginCall',
      'Condition',
      'PluginCall',
      'HumanApproval',
      'PluginCall',
      'Transform',
      'Join',
      'Transform',
      'Join'
    ]);
    expect(
      recipe.nodes.find(({ kind }) => kind === 'HumanApproval')?.config.humanApproval
    ).toMatchObject({ approverUserIds: ['pgXEmM7ePtqL'], approvalMode: 'any' });
    expect(recipe.pluginBinding).toEqual({
      id: UCP_DAP_PLUGIN_BINDING_ID,
      pluginDependencyId: UCP_DAP_PLUGIN_DEPENDENCY_ID,
      operations: [...UCP_DAP_OPERATIONS]
    });
    expect(UCP_DAP_PLUGIN_DEPENDENCY_ID).toBe('ucp_dap_history');
    expect(recipe.dependencyRequirement.revisionDigest).toBe(digest);
  });

  it('publishes only allowed record output and never exposes blocked record details', () => {
    const serialized = JSON.stringify(UCP_DAP_WORKFLOW_SCHEMAS);

    expect(serialized).toContain('providerGuardReport');
    expect(serialized).toContain('blockedRecords');
    expect(serialized).not.toContain('blockedRecordsDetail');
  });

  it('generates unique node ids and rewires an inserted edge through the recipe exit', () => {
    const initial = emptyWorkflow();
    const first = createUCPDAPAuthorizationRecipe(initial, {
      definitionRevisionDigest: digest,
      approverUserId: 'user-1'
    });
    const withFirst = applyUCPDAPAuthorizationRecipe(initial, first);
    const second = createUCPDAPAuthorizationRecipe(withFirst, {
      definitionRevisionDigest: digest,
      approverUserId: 'user-1'
    });

    expect(new Set([...first.nodes, ...second.nodes].map(({ id }) => id)).size).toBe(18);
    const start = initial.graph.nodes.find(({ kind }) => kind === 'Start')!;
    const end = initial.graph.nodes.find(({ kind }) => kind === 'End')!;
    const inserted = applyUCPDAPAuthorizationRecipe(initial, first, {
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: start.id, port: 'success' },
          to: { nodeId: first.entryNodeId, port: 'control' }
        },
        {
          from: { nodeId: first.entryNodeId, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    });

    expect(inserted.graph.controlEdges).toContainEqual({
      from: { nodeId: first.exitNodeId, port: 'success' },
      to: { nodeId: end.id, port: 'control' }
    });
    expect(inserted.graph.schemas.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'UCPDAPPrepareRequest',
        'UCPDAPPrepareResult',
        'UCPDAPExecuteRequest',
        'UCPDAPAuthorizationResult'
      ])
    );
    expect(validateWorkflowSpecDraft(inserted)).toMatchObject({ valid: true, issues: [] });
    expect(parseWorkflowSpec(inserted)).toBeDefined();
  });

  it('rejects missing approver identity and an untrusted revision digest', () => {
    expect(() =>
      createUCPDAPAuthorizationRecipe(emptyWorkflow(), {
        definitionRevisionDigest: digest,
        approverUserId: ''
      })
    ).toThrow();
    expect(() =>
      createUCPDAPAuthorizationRecipe(emptyWorkflow(), {
        definitionRevisionDigest: 'sha256:not-a-digest',
        approverUserId: 'user-1'
      })
    ).toThrow();
  });
});
