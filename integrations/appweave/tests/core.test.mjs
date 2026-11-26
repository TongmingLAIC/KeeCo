import { redactMaterial } from '../../../packages/plugins/src/modules/appweave/engine/material.mjs';
/* global AbortController */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile, cp, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Buffer } from 'node:buffer';
import { newEntityId } from '@keeco/ids';
import {
  openState,
  inside,
  jsonFile,
  digest
} from '../../../packages/plugins/src/modules/appweave/engine/state.mjs';
import { createPluginEngine } from '../../../packages/plugins/src/modules/appweave/engine/host-adapter.mjs';
import { loadUpstream } from '../../../packages/plugins/src/modules/appweave/engine/upstream.mjs';
import {
  prepareSkills,
  collectSkills,
  importDatabase,
  prepareSemantic,
  collectSemantic
} from '../../../packages/plugins/src/modules/appweave/engine/pipeline.mjs';
import { exportSkill } from '../../../packages/plugins/src/modules/appweave/engine/export.mjs';

const upstreamRoot = process.env.APPWEAVE_UPSTREAM_ROOT;
const configuration = upstreamRoot
  ? {
      upstreamRoot,
      upstreamSeal: digest(await readFile(join(upstreamRoot, 'keeco-source-seal.json')))
    }
  : null;
const task = (store, kind, source = []) => store.create(kind, newEntityId(), source);

test('task identities, persistence, idempotency and path boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'appweave-state-test-'));
  let store = await openState(root);
  try {
    const invocation = 'provider-call-id/opaque:001';
    const first = store.create('context', invocation);
    assert.equal(store.create('context', invocation).id, first.id);
    assert.throws(() => store.create('skills', invocation), /conflict/);
    store.update(first.id, 'done', { marker: 'persisted' });
    store.close();
    store = await openState(root);
    assert.equal(store.get(first.id).detail.marker, 'persisted');
    await mkdir(join(root, 'a'));
    await symlink('/tmp', join(root, 'a/outside'));
    await assert.rejects(inside(root, '../escape', { writing: true }), /invalid_path/);
    await assert.rejects(inside(root, 'a/outside/leak', { writing: true }), /symlink/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'original database, semantic and skill task engines, complete package export',
  { skip: !configuration },
  async () => {
    const upstream = await loadUpstream(configuration);
    const root = await mkdtemp(join(tmpdir(), 'appweave-pipeline-test-'));
    const store = await openState(root);
    try {
      const database = task(store, 'database');
      await mkdir(store.directory(database.id), { recursive: true });
      const physical = {
        database_name: 'fixture',
        schemas: [
          {
            schema_name: 'fixture',
            table_name: 'items',
            columns: [
              {
                name: 'id',
                ordinal: 1,
                data_type: 'integer',
                type_kind: 'integer',
                is_nullable: false
              }
            ],
            primary_key: ['id']
          }
        ]
      };
      const dbDetail = await importDatabase(upstream, store, database, {
        sourceRef: 'fixture',
        schema: physical
      });
      store.update(database.id, 'done', dbDetail);
      assert.equal(dbDetail.tables, 1);
      await assert.rejects(
        importDatabase(upstream, store, database, {
          sourceRef: 'fixture',
          schema: { ...physical, schemas: [{ ...physical.schemas[0], table_name: '../../escape' }] }
        }),
        /identifier_invalid/
      );
      const context = task(store, 'context');
      const { NormalizedContextSchema } = await upstream.module(
        'context-model/src/types/context-model.ts'
      );
      const cm = NormalizedContextSchema.parse({
        domain: 'fixture',
        entities: [
          {
            id: 'entity:item',
            name: '条目',
            description: 'fixture entity',
            confidence: 0.8,
            status: 'candidate'
          }
        ],
        operations: [
          {
            id: 'fixture-op',
            confidence: 0.8,
            status: 'candidate',
            name: '读取条目',
            belongs_to_entity: '条目',
            description: '读取条目',
            evidence_ids: [],
            api_evidence_ids: []
          }
        ]
      });
      await jsonFile(join(store.directory(context.id), 'context_model.json'), cm);
      await jsonFile(join(store.directory(context.id), 'evidence_ingest/evidence_catalog.json'), {
        nodes: [],
        edges: []
      });
      store.update(context.id, 'done', {});
      const semantic = task(store, 'semantic', [context.id, database.id]);
      await mkdir(store.directory(semantic.id), { recursive: true });
      const semanticDetail = await prepareSemantic(upstream, store, semantic, {
        contextId: context.id,
        databaseId: database.id
      });
      assert.match(semanticDetail.taskRoot, /semantic-link-bidirectional/);
      const semanticRoot = join(store.directory(semantic.id), semanticDetail.taskRoot);
      for (const phase of ['entity-to-table', 'table-to-entity']) {
        for (const dir of (await readdir(join(semanticRoot, phase))).filter((n) =>
          /^\d{3}_/.test(n)
        )) {
          const input = JSON.parse(await readFile(join(semanticRoot, phase, dir, 'input.json')));
          const result =
            phase === 'entity-to-table'
              ? {
                  task_id: input.task.task_id,
                  input_hash: input.source.input_hash,
                  status: 'completed',
                  entity_decision: {
                    entity_id: input.task.entity_id,
                    physicalization: 'table_backed',
                    bindings: [
                      {
                        table: 'fixture.items',
                        role: 'primary',
                        confidence: 0.8,
                        rationale: 'Fixture mapping only',
                        attribute_bindings: []
                      }
                    ],
                    unmapped_attributes: [],
                    decision_rationale: 'Fixture mapping only'
                  }
                }
              : {
                  module: input.module,
                  tables: input.tables.map((t) => ({
                    table: t.table,
                    row_grain: 'one fixture item',
                    entities: [
                      {
                        entity_id: 'entity:item',
                        role: 'primary_view',
                        verdict: 'support',
                        evidence: 'Fixture mapping only'
                      }
                    ]
                  }))
                };
          await jsonFile(join(semanticRoot, phase, dir, 'result.json'), result);
        }
      }
      let semanticCurrent = store.update(semantic.id, 'waiting_agent', semanticDetail);
      for (const round of [1, 2]) {
        semanticCurrent = store.update(
          semantic.id,
          'waiting_agent',
          await collectSemantic(upstream, store, semanticCurrent, round)
        );
      }
      const recIndex = JSON.parse(await readFile(join(semanticRoot, 'reconcile/INDEX.json')));
      for (const group of recIndex.groups ?? []) {
        const input = JSON.parse(
          await readFile(join(semanticRoot, 'reconcile', group.dir, 'input.json'))
        );
        const edges = input.edges ?? input.candidates;
        if (!edges)
          throw Error('Unexpected reconcile fixture shape: ' + Object.keys(input).join(','));
        await jsonFile(join(semanticRoot, 'reconcile', group.dir, 'result.json'), {
          inputs_hash: input.deps_hash,
          decisions: edges.map((e) => ({
            entity_id: e.entity_id,
            table: input.table,
            disposition: 'keep',
            reason: 'Fixture reviewed both directions'
          }))
        });
      }
      const semanticCollected = await collectSemantic(upstream, store, semanticCurrent, 3);
      store.update(semantic.id, 'done', semanticCollected);
      assert.ok(semanticCollected.version);

      const skillTask = task(store, 'skills', [context.id]);
      await mkdir(store.directory(skillTask.id), { recursive: true });
      const detail = await prepareSkills(upstream, store, skillTask, {
        contextId: context.id,
        semanticId: semantic.id
      });
      let current = store.update(skillTask.id, 'waiting_agent', detail);
      const taskRoot = join(store.directory(skillTask.id), detail.taskRoot);
      await jsonFile(join(taskRoot, 'output/coverage.json'), {
        entries: [
          {
            operation: 'op-001',
            status: 'implemented',
            skill: 'missing-skill',
            operationId: 'list'
          }
        ]
      });
      await assert.rejects(collectSkills(upstream, store, current));
      const output = join(taskRoot, 'output/fixture-skill');
      await cp(
        join(upstream.root, 'build-orchestrator/packages/orchestrator/skill-templates/demo-skill'),
        output,
        { recursive: true }
      );
      const manifest = JSON.parse(await readFile(join(output, 'skill.json')));
      manifest.id = 'fixture-skill';
      manifest.site.name = 'Fixture';
      manifest.version = '1.0.0';
      await jsonFile(join(output, 'skill.json'), manifest);
      await writeFile(
        join(output, 'SKILL.md'),
        '---\nname: fixture-skill\ndescription: Read fixture items for protocol testing.\n---\n\nUse the preserved source after separate runtime validation.\n'
      );
      await jsonFile(join(taskRoot, 'output/coverage.json'), {
        entries: [
          {
            operation: 'op-001',
            status: 'implemented',
            skill: manifest.id,
            operationId: manifest.operations[0].id
          }
        ]
      });
      const collected = await collectSkills(upstream, store, current);
      current = store.update(skillTask.id, 'done', collected);
      const exported = await exportSkill(store, current, 'fixture-skill', upstream);
      assert.equal(exported.executable, true);
      assert.ok(exported.package.files.some((f) => f.path.endsWith('/runtime/http.ts')));
      assert.ok(exported.package.files.some((f) => f.path === 'package.json'));
      const provenance = JSON.parse(
        Buffer.from(
          exported.package.files.find((f) => f.path === 'provenance.json').contentBase64,
          'base64'
        )
      );
      assert.equal(provenance.runtimeVerified, false);
      const collectedManifestPath = join(
        store.directory(current.id),
        'workspace/outputs/05-skills/fixture-skill/skill.json'
      );
      const unsupported = JSON.parse(await readFile(collectedManifestPath));
      unsupported.operations[0].inputSchema = 'references/input.schema.json';
      await jsonFile(collectedManifestPath, unsupported);
      const preserved = await exportSkill(store, current, 'fixture-skill', upstream);
      assert.equal(preserved.executable, false);
      assert.match(preserved.runtimeLimitation, /inline_input_schema/);
      assert.ok(preserved.package.files.some((file) => file.path.endsWith('/src/index.ts')));
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'engine enforces current authority, raw-material scope and missing database source',
  { skip: !configuration },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'appweave-engine-test-'));
    const engine = await createPluginEngine({ configuration, evidenceDirectory: directory });
    const call = (toolName, args = {}, extra = {}) =>
      engine.call({
        toolName,
        arguments: args,
        invocationId: newEntityId(),
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        ...extra
      });
    try {
      await assert.rejects(
        call(
          'appweave.tasks.list',
          {},
          {
            assertCurrent: async () => {
              throw Error('revoked');
            }
          }
        ),
        /revoked/
      );
      await assert.rejects(
        call('appweave.database.probe', { sourceRef: 'not-configured' }),
        /not_configured/
      );
      const result = await call('appweave.tasks.list');
      assert.equal(result.structuredContent.result[0].state, 'failed');
      // A refused read is a readable outcome of the call, not a transport failure.
      const denied = await call('appweave.task.read', {
        taskId: result.structuredContent.result[0].id,
        path: 'physical_schema.json'
      });
      assert.equal(denied.structuredContent.result.code, 'appweave_material_scope_denied');
      assert.equal(denied.structuredContent.result.state, 'rejected');
      assert.equal(denied.structuredContent.result.content, undefined);
    } finally {
      await engine.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

test(
  'material redaction removes HTTP secrets and preserves runtime auth declarations',
  { skip: !configuration },
  async () => {
    const upstream = await loadUpstream(configuration);
    const output = JSON.parse(
      await redactMaterial(
        upstream,
        JSON.stringify({
          headers: { Authorization: 'secret', Cookie: 'session=secret' },
          execution: { auth: ['existing_session'] },
          url: 'https://user:secret@example.invalid/api?token=secret',
          password: 'secret'
        }),
        'fixture.json',
        true
      )
    );
    assert.ok(!JSON.stringify(output).includes('secret'));
    assert.deepEqual(output.execution.auth, ['existing_session']);
  }
);
