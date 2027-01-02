import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AgentPlatformError,
  InMemoryAgentPlatformStore,
  SOURCE_VERSIONS,
  WorkflowAuthoringService,
  buildResolutionOnly,
  canonicalizeWorkflowSpec,
  containsSensitiveMaterial,
  externalWorkflowNativeNodeId,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P12c batch 5b workflow import contract: the coze/bisheng adapters convert
 * only the closed unit graph (one entry/start, one exit/end, one direct edge);
 * anything else yields resolution items and persists nothing (`needs_resolution`).
 * Envelope hygiene (size, sensitive material, scaffold sanity) fails closed.
 * Runs identically against the in-memory and PostgreSQL adapters.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SCAFFOLD = {
  metadata: { key: 'imported-unit', name: 'Imported Unit', description: '', tags: [] },
  executionRequirements: { maxWallTimeSeconds: 300, maxNodeRuns: 0, networkPolicy: 'denied' },
  evaluationPolicy: { requiredSuites: [] },
  observabilityPolicy: { traceLevel: 'execution', logRetentionDays: 30, metrics: [] },
  dependencyRequirements: [],
  graph: { schemas: [], limits: { maxNodeRuns: 0, maxWallTimeSeconds: 300 } }
};

const BISHENG_SCAFFOLD = {
  ...SCAFFOLD,
  graph: {
    schemas: [{ name: 'TextOut', schema: { type: 'string' } }],
    limits: { maxNodeRuns: 0, maxWallTimeSeconds: 300 }
  }
};

const COZE_DIRECT_EXPORT = JSON.stringify({
  nodes: [
    {
      id: 'entry-1',
      type: '1',
      version: 'v1',
      data: { outputs: [{ name: 'textOut', required: true, type: 'string' }] },
      blocks: []
    },
    {
      id: 'exit-1',
      type: '2',
      version: 'v1',
      data: {
        inputs: {
          inputParameters: [
            {
              name: 'result',
              input: {
                type: 'string',
                value: {
                  type: 'ref',
                  content: { blockID: 'entry-1', name: 'textOut', source: 'block-output' }
                }
              }
            }
          ]
        }
      },
      blocks: []
    }
  ],
  edges: [{ sourceNodeID: 'entry-1', targetNodeID: 'exit-1' }],
  versions: { loop: 'v2' }
});

const BISHENG_DIRECT_EXPORT = JSON.stringify({
  nodes: [
    { id: 's1', data: { id: 's1', type: 'start', v: 1, group_params: [] } },
    { id: 'e1', data: { id: 'e1', type: 'end', v: 1, group_params: [] } }
  ],
  edges: [{ id: 'edge-1', source: 's1', sourceHandle: 'out', target: 'e1', targetHandle: 'in' }]
});

const cozeSource = (exportText: string, scaffold: unknown = SCAFFOLD) => ({
  kind: 'coze',
  version: 'coze.canvas/v1',
  coze: { export: exportText, scaffold }
});

const bishengSource = (exportText: string, scaffold: unknown = BISHENG_SCAFFOLD) => ({
  kind: 'bisheng',
  version: 'bisheng.flow/v1',
  bisheng: { export: exportText, scaffold }
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(AgentPlatformError);
  expect((error as AgentPlatformError).code).toBe(code);
}

function contractSuite(
  label: string,
  make: () => Promise<{ authoring: WorkflowAuthoringService }>
): void {
  describe(`workflow import (${label})`, () => {
    it('imports a direct coze unit graph into a persisted workflow', async () => {
      const { authoring } = await make();
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Imported Unit',
        actor: 'author-1',
        source: cozeSource(COZE_DIRECT_EXPORT)
      });
      expect(result.status).toBe('imported');
      expect(result.resolutionItems).toEqual([]);
      expect(result.diagnosticCodes).toEqual([]);
      const workflow = result.workflow;
      expect(workflow).toBeDefined();
      const draft = await authoring.getDraft('t1', workflow!.id);
      const startId = externalWorkflowNativeNodeId('coze', 'entry-1');
      const endId = externalWorkflowNativeNodeId('coze', 'exit-1');
      expect(draft.spec.interface).toEqual({
        inputSchemaRef: '#/schemas/TextOut',
        outputSchemaRef: '#/schemas/TextOut'
      });
      expect(draft.spec.graph.schemas).toEqual([{ name: 'TextOut', schema: { type: 'string' } }]);
      expect(draft.spec.graph.nodes).toEqual([
        { id: startId, kind: 'start', name: '', config: {} },
        { id: endId, kind: 'end', name: '', config: {} }
      ]);
      expect(draft.spec.graph.controlEdges).toEqual([
        { id: '', from: startId, to: endId, condition: '' }
      ]);
      expect(draft.spec.metadata.key).toBe('imported-unit');
      // The derived spec is canonicalizable as-is (revision pins work).
      expect(() => canonicalizeWorkflowSpec(draft.spec)).not.toThrow();
    });

    it('imports a direct bisheng unit graph using the scaffold-derived contract', async () => {
      const { authoring } = await make();
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Imported Unit',
        actor: 'author-1',
        source: bishengSource(BISHENG_DIRECT_EXPORT)
      });
      expect(result.status).toBe('imported');
      expect(result.resolutionItems).toEqual([]);
      // Edge handles are validated presentation metadata: a diagnostic, not an item.
      expect(result.diagnosticCodes).toEqual(['source_edge_handles_ignored']);
      const draft = await authoring.getDraft('t1', result.workflow!.id);
      const startId = externalWorkflowNativeNodeId('bisheng', 's1');
      const endId = externalWorkflowNativeNodeId('bisheng', 'e1');
      expect(draft.spec.graph.schemas).toEqual([{ name: 'TextOut', schema: { type: 'string' } }]);
      expect(draft.spec.graph.nodes.map((node) => node.id)).toEqual([startId, endId]);
      expect(draft.spec.graph.controlEdges).toEqual([
        { id: '', from: startId, to: endId, condition: '' }
      ]);
    });

    it('returns needs_resolution for an unmappable coze graph and persists nothing', async () => {
      const { authoring } = await make();
      const withLlm = JSON.stringify({
        nodes: [
          {
            id: 'entry-1',
            type: '1',
            version: 'v1',
            data: { outputs: [{ name: 'textOut', required: true, type: 'string' }] },
            blocks: []
          },
          { id: 'llm-1', type: '3', version: 'v1', data: {}, blocks: [] }
        ],
        edges: [],
        versions: { loop: 'v2' }
      });
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Nope',
        actor: 'author-1',
        source: cozeSource(withLlm)
      });
      expect(result.status).toBe('needs_resolution');
      expect(result.workflow).toBeUndefined();
      const codes = result.resolutionItems.map((item) => item.code);
      expect(codes).toContain('source_node_llm_unsupported');
      expect(codes).toContain('source_exit_cardinality_unsupported');
      expect(await authoring.listWorkflows('t1')).toEqual([]);
    });

    it('collapses an out-of-schema coze export to the unknown-field item', async () => {
      const { authoring } = await make();
      const exportText = JSON.stringify({
        nodes: [],
        edges: [],
        versions: { loop: 'v2' },
        surprise: true
      });
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Nope',
        actor: 'author-1',
        source: cozeSource(exportText)
      });
      expect(result.status).toBe('needs_resolution');
      expect(result.resolutionItems).toEqual([
        {
          code: 'source_schema_unknown_field',
          path: '/source/coze/export',
          sourceElementId: 'schema',
          message: 'Source export contains a field outside the pinned schema.'
        }
      ]);
    });

    it('returns needs_resolution when the bisheng unit contract is missing', async () => {
      const { authoring } = await make();
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Nope',
        actor: 'author-1',
        source: bishengSource(BISHENG_DIRECT_EXPORT, SCAFFOLD)
      });
      expect(result.status).toBe('needs_resolution');
      expect(result.resolutionItems.map((item) => item.code)).toContain(
        'source_unit_contract_unsupported'
      );
      expect(await authoring.listWorkflows('t1')).toEqual([]);
    });

    it('inventories bisheng group parameters as resolution items', async () => {
      const { authoring } = await make();
      const exportText = JSON.stringify({
        nodes: [
          {
            id: 's1',
            data: {
              id: 's1',
              type: 'start',
              v: 1,
              group_params: [
                {
                  name: 'inputs',
                  description: 'inputs',
                  params: [{ key: 'query', type: 'string', value: 'hello' }]
                }
              ]
            }
          },
          { id: 'e1', data: { id: 'e1', type: 'end', v: 1, group_params: [] } }
        ],
        edges: [
          { id: 'edge-1', source: 's1', sourceHandle: 'out', target: 'e1', targetHandle: 'in' }
        ]
      });
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Nope',
        actor: 'author-1',
        source: bishengSource(exportText)
      });
      expect(result.status).toBe('needs_resolution');
      const codes = result.resolutionItems.map((item) => item.code);
      expect(codes).toContain('source_group_parameter_unsupported');
      expect(codes).toContain('source_expression_unsupported');
    });

    it('fails closed on envelope hygiene violations', async () => {
      const { authoring } = await make();
      const base = { tenantId: 't1', name: 'Nope', actor: 'author-1' };
      // Version / kind mismatch.
      await expectCode(
        authoring.importWorkflow({
          ...base,
          source: {
            kind: 'coze',
            version: 'coze.canvas/v2',
            coze: { export: '{}', scaffold: SCAFFOLD }
          }
        }),
        'workflow_import_invalid'
      );
      // Both payloads at once.
      await expectCode(
        authoring.importWorkflow({
          ...base,
          source: {
            kind: 'coze',
            version: 'coze.canvas/v1',
            coze: { export: '{}', scaffold: SCAFFOLD },
            bisheng: { export: '{}', scaffold: BISHENG_SCAFFOLD }
          }
        }),
        'workflow_import_invalid'
      );
      // Oversized export (> 1 MiB).
      await expectCode(
        authoring.importWorkflow({ ...base, source: cozeSource(` ${'x'.repeat(1048576)}`) }),
        'workflow_import_invalid'
      );
      // Plaintext credential material in the export.
      await expectCode(
        authoring.importWorkflow({
          ...base,
          source: cozeSource(
            JSON.stringify({ nodes: [], edges: [], versions: { loop: 'v2' }, apiKey: 'sk-live-1' })
          )
        }),
        'workflow_import_invalid'
      );
      // Unbounded scaffold wall time.
      await expectCode(
        authoring.importWorkflow({
          ...base,
          source: cozeSource(COZE_DIRECT_EXPORT, {
            ...SCAFFOLD,
            graph: { schemas: [], limits: { maxNodeRuns: 0, maxWallTimeSeconds: 0 } }
          })
        }),
        'workflow_import_invalid'
      );
      // Sensitive material inside the scaffold (assignment at a value start).
      await expectCode(
        authoring.importWorkflow({
          ...base,
          source: cozeSource(COZE_DIRECT_EXPORT, {
            ...SCAFFOLD,
            metadata: { ...SCAFFOLD.metadata, description: 'apiKey=sk-live-2' }
          })
        }),
        'workflow_import_invalid'
      );
      // Malformed export JSON.
      await expectCode(
        authoring.importWorkflow({ ...base, source: cozeSource('{not json') }),
        'workflow_import_invalid'
      );
      // Deeply nested JSON must not stack-overflow and downgrade to the regex fallback.
      const deepPadding = '['.repeat(15000) + ']'.repeat(15000);
      const deepSiblingSecret = `{"pad":${deepPadding},"api.key":"sk-live-secret-123"}`;
      const deepInnerSecret = '['.repeat(15000) + '{"user password":"hunter2"}' + ']'.repeat(15000);
      const deepBenign = `{"pad":${deepPadding}}`;
      expect(containsSensitiveMaterial(deepSiblingSecret)).toBe(true);
      expect(containsSensitiveMaterial(deepInnerSecret)).toBe(true);
      expect(containsSensitiveMaterial(deepBenign)).toBe(false);
      await expectCode(
        authoring.importWorkflow({ ...base, source: cozeSource(deepSiblingSecret) }),
        'workflow_import_invalid'
      );
      await expectCode(
        authoring.importWorkflow({ ...base, source: cozeSource(deepInnerSecret) }),
        'workflow_import_invalid'
      );
    });

    it('scans deeply nested construction source JSON iteratively without stack overflow', () => {
      const deepPadding = '['.repeat(15000) + ']'.repeat(15000);
      const deepSensitive = `{"pad":${deepPadding},"api.key":"sk-live-secret-123"}`;
      const deepBenign = `{"pad":${deepPadding}}`;
      const seed = [
        { code: 'unmapped', path: '/pad', sourceElementId: 'pad', message: 'unmapped' }
      ];
      try {
        buildResolutionOnly('native', SOURCE_VERSIONS.native, 'rev-1', deepSensitive, [], seed);
        expect.unreachable('expected sensitive deeply nested JSON to be rejected');
      } catch (err) {
        expect(err).toBeInstanceOf(AgentPlatformError);
        expect((err as AgentPlatformError).code).toBe('construction_source_invalid');
      }
      const conversion = buildResolutionOnly(
        'native',
        SOURCE_VERSIONS.native,
        'rev-1',
        deepBenign,
        [],
        seed
      );
      expect(conversion.resolutionItems).toHaveLength(1);
    });

    it('keeps imported workflows inside their tenant', async () => {
      const { authoring } = await make();
      const result = await authoring.importWorkflow({
        tenantId: 't1',
        name: 'Imported Unit',
        actor: 'author-1',
        source: cozeSource(COZE_DIRECT_EXPORT)
      });
      expect(result.status).toBe('imported');
      await expectCode(authoring.getWorkflow('t2', result.workflow!.id), 'workflow_not_found');
      expect(await authoring.listWorkflows('t2')).toEqual([]);
    });
  });
}

contractSuite('memory', async () => ({
  authoring: new WorkflowAuthoringService(new InMemoryAgentPlatformStore())
}));

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workflow import (PostgreSQL)', () => {
  async function makePg(): Promise<{ authoring: WorkflowAuthoringService }> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `workflow_import_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    return {
      authoring: new WorkflowAuthoringService(
        new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        })
      )
    };
  }

  contractSuite('pg', makePg);
});
