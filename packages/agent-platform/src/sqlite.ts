import { migrateAssetRecord } from '@keeco/contracts';
import { serialize, deserialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { draftTextBackup, migrateDraftText } from './draft-text.js';
import { newEntityId } from '@keeco/ids';
import { preserveDraftSource } from './source-evidence.js';
import type { AgentDraftRecord, WorkflowRecord } from './types.js';
import type { SqliteDatabase } from '@keeco/storage';
import {
  SqlAgentPlatformStore,
  agentPlatformRowInserts,
  openSqliteAgentPlatformTables,
  sqliteAgentPlatformOptions
} from './sql-store.js';
import { sqliteEngine, type EngineStatement, type EngineValue } from '@keeco/storage/driver';
import type { AgentAuthoringSnapshotRecord } from './agent-debug.js';
import type { WorkflowDebugRuntimeRevisionRecord } from './workflow-debug.js';
import { workflowRowInserts } from './sql-workflow-store.js';
import { agentRowInserts } from './sql-agent-tables.js';
import type {
  WorkflowAdmissionDecisionRecord,
  WorkflowProductionReleaseRecord,
  WorkflowRuntimeRevisionRecord,
  WorkflowValidationEvidenceRecord
} from './workflow-lifecycle.js';

/** Checkpoint maps whose records now live in the shared relational tables. */
const relationalMaps: Record<string, (record: never) => EngineStatement | EngineStatement[]> = {
  agentSnapshots: (record: AgentAuthoringSnapshotRecord) =>
    agentPlatformRowInserts.agentSnapshot({
      ...record,
      purpose: record.purpose ?? 'debug',
      workflowBindings: record.workflowBindings ?? [],
      capabilityResolutions: record.capabilityResolutions ?? [],
      viewDigest: record.viewDigest ?? '',
      createdBy: record.createdBy ?? ''
    }),
  workflowDebugRevisions: (record: WorkflowDebugRuntimeRevisionRecord) =>
    agentPlatformRowInserts.workflowDebugRevision({
      ...record,
      environmentId: record.environmentId ?? ''
    }),
  installationConfigurations: agentPlatformRowInserts.installationConfiguration,
  pluginDefinitions: agentPlatformRowInserts.pluginDefinition,
  pluginProviders: agentPlatformRowInserts.pluginProviderRevision,
  pluginResolutions: agentPlatformRowInserts.pluginResolution,
  workflows: (record: WorkflowRecord) =>
    workflowRowInserts.workflow({
      ...record,
      description: record.description ?? '',
      tags: record.tags ?? []
    }),
  workflowDrafts: workflowRowInserts.draft,
  workflowEditors: workflowRowInserts.editor,
  workflowRevisions: workflowRowInserts.revision,
  workflowSnapshots: workflowRowInserts.snapshot,
  workflowCandidates: workflowRowInserts.candidate,
  workflowEvidence: (record: WorkflowValidationEvidenceRecord) =>
    workflowRowInserts.evidence({
      ...record,
      reasonCodes: record.reasonCodes ?? [],
      findings: record.findings ?? []
    }),
  workflowDecisions: (record: WorkflowAdmissionDecisionRecord) =>
    workflowRowInserts.decision({ ...record, reasonCodes: record.reasonCodes ?? [] }),
  workflowReleases: (record: WorkflowProductionReleaseRecord) =>
    workflowRowInserts.release({
      ...record,
      releaseNotes: record.releaseNotes ?? '',
      rolloutConstraints: record.rolloutConstraints ?? []
    }),
  workflowRevocations: workflowRowInserts.revocation,
  workflowRuntimeRevisions: (record: WorkflowRuntimeRevisionRecord) =>
    workflowRowInserts.runtimeRevision({
      ...record,
      pluginResolutionDigests: record.pluginResolutionDigests ?? []
    }),
  workflowPluginResolutions: workflowRowInserts.pluginResolution,
  workflowInstallations: workflowRowInserts.installation,
  agents: agentRowInserts.agent,
  creationEvidence: agentRowInserts.creationEvidence,
  serviceLicenses: agentRowInserts.serviceLicense,
  serviceLicenseRevocations: agentRowInserts.serviceLicenseRevocation,
  drafts: agentRowInserts.draft,
  editors: agentRowInserts.editor,
  revisions: agentRowInserts.revision,
  candidates: agentRowInserts.candidate,
  decisions: agentRowInserts.decision,
  releases: agentRowInserts.release,
  revocations: agentRowInserts.revocation,
  installations: agentRowInserts.installation,
  constructionRuns: agentRowInserts.constructionRun,
  constructionInputs: agentRowInserts.constructionInput,
  constructionOutputs: agentRowInserts.constructionConversion,
  constructionSteps: agentRowInserts.constructionStep,
  sourceSnapshots: agentRowInserts.sourceSnapshot,
  candidateSources: agentRowInserts.candidateSource,
  artifactRevisions: agentRowInserts.artifactRevision,
  constructionArtifacts: agentRowInserts.constructionArtifact,
  candidateArtifacts: agentRowInserts.candidateArtifact,
  candidateConfigurations: agentRowInserts.candidateConfiguration,
  evidence: agentRowInserts.evidence
};

/** The personal-local host's Agent platform store over its SQLite database. */
export async function openSqliteAgentPlatformStore(
  db: SqliteDatabase
): Promise<SqlAgentPlatformStore> {
  await db.migrate('agent-platform', 1, [
    {
      sql: 'CREATE TABLE agent_platform_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,state BLOB NOT NULL)'
    }
  ]);
  await db.migrate('agent-platform-localization-i18n', 1, [
    {
      sql: 'CREATE TABLE agent_i18n_backup (map_name TEXT NOT NULL, record_key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(map_name,record_key))'
    }
  ]);
  await db.migrate('agent-platform-chunks', 1, [
    {
      sql: 'CREATE TABLE agent_platform_state_chunks(snapshot_id TEXT NOT NULL,ordinal INTEGER NOT NULL,bytes TEXT NOT NULL,PRIMARY KEY(snapshot_id,ordinal))'
    }
  ]);
  await db.migrate('agent-platform-owner-installations', 1, [
    { sql: 'CREATE TABLE agent_owner_backup AS SELECT * FROM agent_platform_state' },
    { sql: 'CREATE TABLE agent_owner_chunk_backup AS SELECT * FROM agent_platform_state_chunks' }
  ]);
  await openSqliteAgentPlatformTables(db);
  await db.coordinate('agent-platform', () =>
    db.query(
      "DELETE FROM agent_platform_state_chunks WHERE snapshot_id NOT IN (SELECT substr(CAST(state AS TEXT),5) FROM agent_platform_state WHERE CAST(state AS TEXT) LIKE 'ref:%')"
    )
  );
  await moveCheckpoint(db);
  return new SqlAgentPlatformStore(sqliteEngine(db), sqliteAgentPlatformOptions(db));
}

/**
 * Moves the records of an earlier checkpoint into their tables, in the same
 * transaction that replaces the checkpoint with what no table holds.
 */
async function moveCheckpoint(db: SqliteDatabase): Promise<void> {
  await db.coordinate('agent-platform', async () => {
    const row = (
      await db.query('SELECT revision,state FROM agent_platform_state WHERE singleton=1')
    ).rows[0];
    if (!row) return;
    const backups: { sql: string; params: EngineValue[] }[] = [];
    const moved: { sql: string; params: EngineValue[] }[] = [];
    let bytes: Buffer;
    if (typeof row.state === 'string' && row.state.startsWith('ref:')) {
      const chunks: string[] = [];
      for (;;) {
        const page = (
          await db.query(
            'SELECT ordinal,bytes FROM agent_platform_state_chunks WHERE snapshot_id=? AND ordinal>=? ORDER BY ordinal LIMIT 16',
            [row.state.slice(4), chunks.length]
          )
        ).rows;
        for (const chunk of page) {
          if (
            Number(chunk.ordinal) !== chunks.length ||
            typeof chunk.bytes !== 'string' ||
            chunk.bytes.length > 256 * 1024
          )
            throw new Error('Incomplete Agent platform checkpoint');
          chunks.push(chunk.bytes);
          if (chunks.length > 768)
            throw new Error('Agent platform checkpoint exceeds host storage budget');
        }
        if (page.length < 16) break;
      }
      if (!chunks.length) throw new Error('Incomplete Agent platform checkpoint');
      bytes = inflateRawSync(Buffer.from(chunks.join(''), 'base64'), {
        maxOutputLength: 128 * 1024 * 1024
      });
    } else if (row.state instanceof Uint8Array) bytes = Buffer.from(row.state);
    else throw new Error('Invalid Agent platform storage');
    const stored = deserialize(bytes) as {
      schema: number;
      maps: Record<string, ReadonlyMap<string, unknown>>;
    };
    if (
      !Number.isInteger(stored.schema) ||
      stored.schema < 1 ||
      stored.schema > 13 ||
      !stored.maps ||
      typeof stored.maps !== 'object'
    )
      throw new Error('Unsupported Agent platform storage');
    for (const mapName of ['agents', 'workflows']) {
      const records = stored.maps[mapName];
      if (!records) continue;
      const upgraded = new Map(records);
      for (const [key, value] of records) {
        const before = JSON.stringify(value);
        const next = migrateAssetRecord(value as object);
        if (JSON.stringify(next) === before) continue;
        backups.push({
          sql: 'INSERT OR IGNORE INTO agent_i18n_backup VALUES(?,?,?)',
          params: [mapName, key, before]
        });
        upgraded.set(key, next);
      }
      stored.maps[mapName] = upgraded;
    }
    for (const [mapName, kind] of [
      ['drafts', 'agent'],
      ['workflowDrafts', 'workflow']
    ] as const) {
      const records = stored.maps[mapName];
      if (!records) continue;
      const upgraded = new Map(records);
      for (const [key, value] of records) {
        const draft = value as AgentDraftRecord;
        const migrated = migrateDraftText(kind, draft.spec);
        if (!migrated) continue;
        const next = { ...draft, ...migrated, version: draft.version + 1 } as AgentDraftRecord;
        const backup = draftTextBackup(kind, draft.id, draft);
        backups.push({ sql: backup.sql, params: [...(backup.params ?? [])] });
        upgraded.set(key, kind === 'agent' ? preserveDraftSource(draft, next) : next);
      }
      stored.maps[mapName] = upgraded;
    }
    let remapped = false;
    const installations = stored.maps['workflowInstallations'];
    if (installations) {
      const upgraded = new Map(installations);
      for (const [id, value] of installations) {
        const record = value as Record<string, unknown>;
        if (!('accountId' in record)) continue;
        const mapped = (
          await db.query('SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=?', [
            String(record['accountId'])
          ])
        ).rows[0];
        if (!mapped) throw new Error('workflow_installation_owner_unmapped');
        const { accountId: _legacy, ...rest } = record;
        upgraded.set(id, { ...rest, ownerId: String(mapped.owner_id) });
        remapped = true;
      }
      stored.maps['workflowInstallations'] = upgraded;
    }
    for (const [mapName, insert] of Object.entries(relationalMaps)) {
      const records = stored.maps[mapName];
      if (!records) continue;
      if (!(records instanceof Map)) throw new Error('Invalid Agent platform state');
      for (const record of records.values())
        for (const { sql, params = [] } of [insert(record as never)].flat())
          moved.push({ sql, params: [...params] });
      delete stored.maps[mapName];
    }
    if (!remapped && !backups.length && !moved.length) return;
    // Schema 13 holds no relational map; an older reader must refuse it rather
    // than take the moved maps as empty.
    const encoded = deflateRawSync(serialize({ schema: 13, maps: stored.maps })).toString('base64');
    const snapshotId = newEntityId();
    // Stage immutable bounded chunks. Only the final CAS makes the complete
    // checkpoint visible; interrupted staging never replaces the old state.
    for (let offset = 0, ordinal = 0; offset < encoded.length; offset += 256 * 1024, ordinal++)
      await db.query('INSERT INTO agent_platform_state_chunks VALUES(?,?,?)', [
        snapshotId,
        ordinal,
        encoded.slice(offset, offset + 256 * 1024)
      ]);
    await db.transaction([
      ...backups,
      ...moved,
      {
        sql: 'UPDATE agent_platform_state SET state=?,revision=revision+1 WHERE singleton=1 AND revision=? RETURNING revision',
        params: [`ref:${snapshotId}`, Number(row.revision)],
        expectRows: 1
      }
    ]);
    await db.query('DELETE FROM agent_platform_state_chunks WHERE snapshot_id<>?', [snapshotId]);
  });
}
