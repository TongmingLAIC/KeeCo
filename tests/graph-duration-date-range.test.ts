import { expect, it } from 'vitest';
import { parseWorkflowSpec } from '../packages/contracts/src/graph-definition-parser.js';

const text = { type: 'string', enum: [], properties: [], required: [] };

function workflow(maxWallTimeSeconds: number) {
  return {
    apiVersion: 'workflow.tlaic.io/v1alpha1',
    kind: 'Workflow',
    metadata: { key: 'workflow', name: 'Workflow', description: '', tags: [] },
    interface: { inputSchemaRef: '#/schemas/Text', outputSchemaRef: '#/schemas/Text' },
    graph: {
      schemaVersion: 'workflow.tlaic.io/v1alpha1',
      entryNodeId: 'start',
      nodes: [
        {
          id: 'start',
          kind: 'Start',
          kindVersion: 'v1',
          inputs: [],
          outputs: [{ name: 'value', schemaRef: '#/schemas/Text' }],
          failurePolicy: { mode: 'fail' },
          config: {}
        },
        {
          id: 'end',
          kind: 'End',
          kindVersion: 'v1',
          inputs: [
            {
              name: 'result',
              schemaRef: '#/schemas/Text',
              expression: { kind: 'ref', ref: { reference: 'start.value' } }
            }
          ],
          outputs: [],
          failurePolicy: { mode: 'fail' },
          config: {}
        }
      ],
      controlEdges: [
        { from: { nodeId: 'start', port: 'success' }, to: { nodeId: 'end', port: 'control' } }
      ],
      schemas: [{ name: 'Text', schema: text }],
      limits: { maxNodeRuns: 0, maxWallTimeSeconds }
    },
    pluginBindings: [],
    stateContract: { slots: [] },
    triggerContract: {
      triggers: [{ id: 'manual', kind: 'manual', inputSchemaRef: '#/schemas/Text' }]
    },
    executionRequirements: { maxNodeRuns: 0, maxWallTimeSeconds, networkPolicy: 'denied' },
    evaluationPolicy: { requiredSuites: [] },
    observabilityPolicy: { traceLevel: 'node', logRetentionDays: 30, metrics: [] },
    dependencyRequirements: []
  };
}

it('accepts a wall-time limit that fits in a date', () => {
  expect(parseWorkflowSpec(workflow(300)).graph.limits.maxWallTimeSeconds).toBe(300);
});

it('rejects a wall-time limit that overflows a date and would be ignored at runtime', () => {
  expect(() => parseWorkflowSpec(workflow(Number.MAX_SAFE_INTEGER))).toThrow(/maxWallTimeSeconds/);
});
