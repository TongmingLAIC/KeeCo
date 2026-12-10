import { migrateAssetDocument, migrateAssetRecord } from '@keeco/contracts';
import { serialize, deserialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { fingerprintSpec, type AgentSpec } from './spec.js';
import { fingerprintWorkflowSpec, type WorkflowSpec } from './workflow-spec.js';
import { newEntityId } from '@keeco/ids';
import { preserveDraftSource } from './source-evidence.js';
import { SqliteAuthorizationAuditStore } from '@keeco/identity';
import {
  assertServiceLicenseAudit,
  type AgentServiceLicense,
  type AgentServiceLicenseRevocation
} from './service-license.js';
import type { AgentDraftRecord } from './types.js';
import { AgentPlatformError } from './types.js';
import type { SqliteDatabase } from '@keeco/storage';
import { InMemoryAgentPlatformStore } from './memory.js';
import type { AgentPlatformStore } from './store.js';

/** SQLite owns every read and atomic transition; the shared domain state never survives an operation. */
export class SqliteAgentPlatformStore implements AgentPlatformStore {
  async replaceServiceLicense(
    record: AgentServiceLicense,
    revocation: AgentServiceLicenseRevocation
  ) {
    record = structuredClone(record);
    revocation = structuredClone(revocation);
    const audit = await SqliteAuthorizationAuditStore.open(this.db);
    const decision = await audit.readDecision(record.scope, record.decisionId);
    assertServiceLicenseAudit(record, decision);
    assertServiceLicenseAudit(revocation, decision);
    return this.access(true, (state) => state.replaceServiceLicense(record, revocation));
  }
  async insertServiceLicense(record: AgentServiceLicense) {
    record = structuredClone(record);
    const audit = await SqliteAuthorizationAuditStore.open(this.db);
    assertServiceLicenseAudit(record, await audit.readDecision(record.scope, record.decisionId));
    return this.access(true, (state) => state.insertServiceLicense(record));
  }
  getServiceLicense(...args: Parameters<AgentPlatformStore['getServiceLicense']>) {
    return this.access(false, (state) => state.getServiceLicense(...args));
  }
  findServiceLicenseByKey(...args: Parameters<AgentPlatformStore['findServiceLicenseByKey']>) {
    return this.access(false, (state) => state.findServiceLicenseByKey(...args));
  }
  async insertServiceLicenseRevocation(record: AgentServiceLicenseRevocation) {
    record = structuredClone(record);
    const audit = await SqliteAuthorizationAuditStore.open(this.db);
    assertServiceLicenseAudit(record, await audit.readDecision(record.scope, record.decisionId));
    return this.access(true, (state) => state.insertServiceLicenseRevocation(record));
  }
  getServiceLicenseRevocation(
    ...args: Parameters<AgentPlatformStore['getServiceLicenseRevocation']>
  ) {
    return this.access(false, (state) => state.getServiceLicenseRevocation(...args));
  }
  getWorkflowInstallation(
    ...args: Parameters<AgentPlatformStore['getWorkflowInstallation']>
  ): ReturnType<AgentPlatformStore['getWorkflowInstallation']> {
    return this.access(false, (state) => state.getWorkflowInstallation(...args));
  }
  listWorkflowInstallations(
    ...args: Parameters<AgentPlatformStore['listWorkflowInstallations']>
  ): ReturnType<AgentPlatformStore['listWorkflowInstallations']> {
    return this.access(false, (state) => state.listWorkflowInstallations(...args));
  }
  putWorkflowInstallation(
    ...args: Parameters<AgentPlatformStore['putWorkflowInstallation']>
  ): ReturnType<AgentPlatformStore['putWorkflowInstallation']> {
    if (!args[0].ownerId || args[0].accountId !== undefined)
      return Promise.reject(new AgentPlatformError('agent_invalid', 'Local owner required'));
    return this.access(true, (state) => state.putWorkflowInstallation(...args));
  }
  private constructor(private readonly db: SqliteDatabase) {}
  /** Retain the original publication state through a trusted consumer's final
   * read or write. Every original Agent mutation advances this snapshot revision. */
  async withReadCommitGuard<T>(task: () => Promise<T>): Promise<T> {
    const row = (await this.db.query('SELECT revision FROM agent_platform_state WHERE singleton=1'))
      .rows[0];
    if (!row)
      throw new AgentPlatformError('agent_binding_drift', 'Agent source state is unavailable');
    return this.db.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, () =>
      this.db.withReadConsumerGuard(() =>
        this.db.withCommitGuard(
          [
            {
              sql: 'SELECT revision FROM agent_platform_state WHERE singleton=1 AND revision=?',
              params: [Number(row.revision)],
              expectRows: 1,
              repeatableRead: true,
              beforeCommit: true
            }
          ],
          task
        )
      )
    );
  }
  static async open(db: SqliteDatabase) {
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
    await db.coordinate('agent-platform', () =>
      db.query(
        "DELETE FROM agent_platform_state_chunks WHERE snapshot_id NOT IN (SELECT substr(CAST(state AS TEXT),5) FROM agent_platform_state WHERE CAST(state AS TEXT) LIKE 'ref:%')"
      )
    );
    return new SqliteAgentPlatformStore(db);
  }
  private async access<T>(
    write: boolean,
    run: (state: InMemoryAgentPlatformStore) => Promise<T>
  ): Promise<T> {
    return this.db.coordinate('agent-platform', async () => {
      const row = (
        await this.db.query('SELECT revision,state FROM agent_platform_state WHERE singleton=1')
      ).rows[0];
      const backups: { sql: string; params: string[] }[] = [];
      const state = new InMemoryAgentPlatformStore();
      if (row) {
        let bytes: Buffer;
        if (typeof row.state === 'string' && row.state.startsWith('ref:')) {
          const chunks: string[] = [];
          for (;;) {
            const page = (
              await this.db.query(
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
          (stored.schema !== 1 &&
            stored.schema !== 2 &&
            stored.schema !== 3 &&
            stored.schema !== 4 &&
            stored.schema !== 5 &&
            stored.schema !== 6 &&
            stored.schema !== 7 &&
            stored.schema !== 8 &&
            stored.schema !== 9 &&
            stored.schema !== 10) ||
          !stored.maps ||
          typeof stored.maps !== 'object'
        )
          throw new Error('Unsupported Agent platform storage');
        for (const mapName of ['agents', 'workflows', 'drafts', 'workflowDrafts']) {
          const records = stored.maps[mapName];
          if (!records) continue;
          const upgraded = new Map(records);
          for (const [key, value] of records) {
            const before = JSON.stringify(value);
            const draft = value as { spec: unknown; version: number; digest: string };
            const isDraft = mapName === 'drafts' || mapName === 'workflowDrafts';
            const spec = isDraft ? migrateAssetDocument(draft.spec) : undefined;
            const changed = isDraft && JSON.stringify(spec) !== JSON.stringify(draft.spec);
            let next = isDraft
              ? changed
                ? {
                    ...draft,
                    spec,
                    digest:
                      mapName === 'drafts'
                        ? fingerprintSpec(spec as AgentSpec).digest
                        : fingerprintWorkflowSpec(spec as WorkflowSpec).digest,
                    version: draft.version + 1
                  }
                : value
              : migrateAssetRecord(value as object);
            if (changed && mapName === 'drafts') {
              next = preserveDraftSource(value as AgentDraftRecord, next as AgentDraftRecord);
            }
            if (JSON.stringify(next) === before) continue;
            backups.push({
              sql: 'INSERT OR IGNORE INTO agent_i18n_backup VALUES(?,?,?)',
              params: [mapName, key, before]
            });
            upgraded.set(key, next);
          }
          stored.maps[mapName] = upgraded;
        }
        const installations = stored.maps['workflowInstallations'];
        if (installations) {
          const upgraded = new Map(installations);
          for (const [id, value] of installations) {
            const record = value as Record<string, unknown>;
            if (!('accountId' in record)) continue;
            const mapped = (
              await this.db.query(
                'SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=?',
                [String(record['accountId'])]
              )
            ).rows[0];
            if (!mapped) throw new Error('workflow_installation_owner_unmapped');
            const { accountId: _legacy, ...rest } = record;
            upgraded.set(id, { ...rest, ownerId: String(mapped.owner_id) });
            write = true;
          }
          stored.maps['workflowInstallations'] = upgraded;
        }
        state.restore(stored.maps);
      }
      const result = await run(state);
      if (write || backups.length) {
        // Schema 2 adds account workflow installations. Old readers must refuse
        // this checkpoint instead of dropping the new map on their next write.
        // Schema 4 adds immutable creation roots. Older readers must not erase these on write.
        const bytes = serialize({ schema: 10, maps: state.snapshot() });
        if (bytes.length > 128 * 1024 * 1024)
          throw new Error('Agent platform checkpoint exceeds host storage budget');
        const encoded = deflateRawSync(bytes).toString('base64');
        const snapshotId = newEntityId();
        // Stage immutable bounded chunks. Only the final CAS makes the complete
        // checkpoint visible; interrupted staging never replaces the old state.
        for (let offset = 0, ordinal = 0; offset < encoded.length; offset += 256 * 1024, ordinal++)
          await this.db.query('INSERT INTO agent_platform_state_chunks VALUES(?,?,?)', [
            snapshotId,
            ordinal,
            encoded.slice(offset, offset + 256 * 1024)
          ]);
        await this.db.transaction([
          ...backups,
          row
            ? {
                sql: 'UPDATE agent_platform_state SET state=?,revision=revision+1 WHERE singleton=1 AND revision=? RETURNING revision',
                params: [`ref:${snapshotId}`, Number(row.revision)],
                expectRows: 1
              }
            : {
                sql: 'INSERT INTO agent_platform_state VALUES(1,1,?)',
                params: [`ref:${snapshotId}`]
              }
        ]);
        await this.db.query('DELETE FROM agent_platform_state_chunks WHERE snapshot_id<>?', [
          snapshotId
        ]);
      }
      return result;
    });
  }
  createAgent(
    ...args: Parameters<AgentPlatformStore['createAgent']>
  ): ReturnType<AgentPlatformStore['createAgent']> {
    return this.access(true, (state) => state.createAgent(...args));
  }
  getCreationEvidence(
    ...args: Parameters<AgentPlatformStore['getCreationEvidence']>
  ): ReturnType<AgentPlatformStore['getCreationEvidence']> {
    return this.access(false, (state) => state.getCreationEvidence(...args));
  }
  getAgent(
    ...args: Parameters<AgentPlatformStore['getAgent']>
  ): ReturnType<AgentPlatformStore['getAgent']> {
    return this.access(false, (state) => state.getAgent(...args));
  }
  findAgentByIdempotencyKey(
    ...args: Parameters<AgentPlatformStore['findAgentByIdempotencyKey']>
  ): ReturnType<AgentPlatformStore['findAgentByIdempotencyKey']> {
    return this.access(false, (state) => state.findAgentByIdempotencyKey(...args));
  }
  listAgents(
    ...args: Parameters<AgentPlatformStore['listAgents']>
  ): ReturnType<AgentPlatformStore['listAgents']> {
    return this.access(false, (state) => state.listAgents(...args));
  }
  previewAgentDeletion(
    ...args: Parameters<AgentPlatformStore['previewAgentDeletion']>
  ): ReturnType<AgentPlatformStore['previewAgentDeletion']> {
    return this.access(false, (state) => state.previewAgentDeletion(...args));
  }
  deleteAgent(
    ...args: Parameters<AgentPlatformStore['deleteAgent']>
  ): ReturnType<AgentPlatformStore['deleteAgent']> {
    return this.access(true, (state) => state.deleteAgent(...args));
  }
  getDraft(
    ...args: Parameters<AgentPlatformStore['getDraft']>
  ): ReturnType<AgentPlatformStore['getDraft']> {
    if (args[2]) throw new Error('PostgreSQL transaction handles cannot be used with SQLite');
    return this.access(false, (state) => state.getDraft(args[0], args[1]));
  }
  saveDraft(
    ...args: Parameters<AgentPlatformStore['saveDraft']>
  ): ReturnType<AgentPlatformStore['saveDraft']> {
    return this.access(true, (state) => state.saveDraft(...args));
  }
  saveDraftWithAgent(
    ...args: Parameters<AgentPlatformStore['saveDraftWithAgent']>
  ): ReturnType<AgentPlatformStore['saveDraftWithAgent']> {
    return this.access(true, (state) => state.saveDraftWithAgent(...args));
  }
  getEditorDocument(
    ...args: Parameters<AgentPlatformStore['getEditorDocument']>
  ): ReturnType<AgentPlatformStore['getEditorDocument']> {
    return this.access(false, (state) => state.getEditorDocument(...args));
  }
  saveEditorDocument(
    ...args: Parameters<AgentPlatformStore['saveEditorDocument']>
  ): ReturnType<AgentPlatformStore['saveEditorDocument']> {
    return this.access(true, (state) => state.saveEditorDocument(...args));
  }
  insertRevision(
    ...args: Parameters<AgentPlatformStore['insertRevision']>
  ): ReturnType<AgentPlatformStore['insertRevision']> {
    return this.access(true, (state) => state.insertRevision(...args));
  }
  getRevision(
    ...args: Parameters<AgentPlatformStore['getRevision']>
  ): ReturnType<AgentPlatformStore['getRevision']> {
    return this.access(false, (state) => state.getRevision(...args));
  }
  listRevisions(
    ...args: Parameters<AgentPlatformStore['listRevisions']>
  ): ReturnType<AgentPlatformStore['listRevisions']> {
    return this.access(false, (state) => state.listRevisions(...args));
  }
  commitNativeBuild(
    ...args: Parameters<AgentPlatformStore['commitNativeBuild']>
  ): ReturnType<AgentPlatformStore['commitNativeBuild']> {
    return this.access(true, (state) => state.commitNativeBuild(...args));
  }
  commitNativeConstruction(
    ...args: Parameters<AgentPlatformStore['commitNativeConstruction']>
  ): ReturnType<AgentPlatformStore['commitNativeConstruction']> {
    return this.access(true, (state) => state.commitNativeConstruction(...args));
  }
  insertCandidate(
    ...args: Parameters<AgentPlatformStore['insertCandidate']>
  ): ReturnType<AgentPlatformStore['insertCandidate']> {
    return this.access(true, (state) => state.insertCandidate(...args));
  }
  getCandidate(
    ...args: Parameters<AgentPlatformStore['getCandidate']>
  ): ReturnType<AgentPlatformStore['getCandidate']> {
    return this.access(false, (state) => state.getCandidate(...args));
  }
  findCandidateByDigest(
    ...args: Parameters<AgentPlatformStore['findCandidateByDigest']>
  ): ReturnType<AgentPlatformStore['findCandidateByDigest']> {
    return this.access(false, (state) => state.findCandidateByDigest(...args));
  }
  listCandidates(
    ...args: Parameters<AgentPlatformStore['listCandidates']>
  ): ReturnType<AgentPlatformStore['listCandidates']> {
    return this.access(false, (state) => state.listCandidates(...args));
  }
  commitAdmissionDecision(
    ...args: Parameters<AgentPlatformStore['commitAdmissionDecision']>
  ): ReturnType<AgentPlatformStore['commitAdmissionDecision']> {
    return this.access(true, (state) => state.commitAdmissionDecision(...args));
  }
  insertDecision(
    ...args: Parameters<AgentPlatformStore['insertDecision']>
  ): ReturnType<AgentPlatformStore['insertDecision']> {
    return this.access(true, (state) => state.insertDecision(...args));
  }
  getDecision(
    ...args: Parameters<AgentPlatformStore['getDecision']>
  ): ReturnType<AgentPlatformStore['getDecision']> {
    return this.access(false, (state) => state.getDecision(...args));
  }
  listDecisionsForCandidate(
    ...args: Parameters<AgentPlatformStore['listDecisionsForCandidate']>
  ): ReturnType<AgentPlatformStore['listDecisionsForCandidate']> {
    return this.access(false, (state) => state.listDecisionsForCandidate(...args));
  }
  insertRelease(
    ...args: Parameters<AgentPlatformStore['insertRelease']>
  ): ReturnType<AgentPlatformStore['insertRelease']> {
    return this.access(true, (state) => state.insertRelease(...args));
  }
  getRelease(
    ...args: Parameters<AgentPlatformStore['getRelease']>
  ): ReturnType<AgentPlatformStore['getRelease']> {
    return this.access(false, (state) => state.getRelease(...args));
  }
  listReleases(
    ...args: Parameters<AgentPlatformStore['listReleases']>
  ): ReturnType<AgentPlatformStore['listReleases']> {
    return this.access(false, (state) => state.listReleases(...args));
  }
  insertRevocation(
    ...args: Parameters<AgentPlatformStore['insertRevocation']>
  ): ReturnType<AgentPlatformStore['insertRevocation']> {
    return this.access(true, (state) => state.insertRevocation(...args));
  }
  getRevocationForRelease(
    ...args: Parameters<AgentPlatformStore['getRevocationForRelease']>
  ): ReturnType<AgentPlatformStore['getRevocationForRelease']> {
    return this.access(false, (state) => state.getRevocationForRelease(...args));
  }
  saveInstallation(
    ...args: Parameters<AgentPlatformStore['saveInstallation']>
  ): ReturnType<AgentPlatformStore['saveInstallation']> {
    return this.access(true, (state) => state.saveInstallation(...args));
  }
  getInstallation(
    ...args: Parameters<AgentPlatformStore['getInstallation']>
  ): ReturnType<AgentPlatformStore['getInstallation']> {
    return this.access(false, (state) => state.getInstallation(...args));
  }
  getInstallationById(
    ...args: Parameters<AgentPlatformStore['getInstallationById']>
  ): ReturnType<AgentPlatformStore['getInstallationById']> {
    return this.access(false, (state) => state.getInstallationById(...args));
  }
  listInstallations(
    ...args: Parameters<AgentPlatformStore['listInstallations']>
  ): ReturnType<AgentPlatformStore['listInstallations']> {
    return this.access(false, (state) => state.listInstallations(...args));
  }
  saveAgent(
    ...args: Parameters<AgentPlatformStore['saveAgent']>
  ): ReturnType<AgentPlatformStore['saveAgent']> {
    return this.access(true, (state) => state.saveAgent(...args));
  }
  createWorkflow(
    ...args: Parameters<AgentPlatformStore['createWorkflow']>
  ): ReturnType<AgentPlatformStore['createWorkflow']> {
    return this.access(true, (state) => state.createWorkflow(...args));
  }
  getWorkflow(
    ...args: Parameters<AgentPlatformStore['getWorkflow']>
  ): ReturnType<AgentPlatformStore['getWorkflow']> {
    return this.access(false, (state) => state.getWorkflow(...args));
  }
  findWorkflowByIdempotencyKey(
    ...args: Parameters<AgentPlatformStore['findWorkflowByIdempotencyKey']>
  ): ReturnType<AgentPlatformStore['findWorkflowByIdempotencyKey']> {
    return this.access(false, (state) => state.findWorkflowByIdempotencyKey(...args));
  }
  listWorkflows(
    ...args: Parameters<AgentPlatformStore['listWorkflows']>
  ): ReturnType<AgentPlatformStore['listWorkflows']> {
    return this.access(false, (state) => state.listWorkflows(...args));
  }
  saveWorkflow(
    ...args: Parameters<AgentPlatformStore['saveWorkflow']>
  ): ReturnType<AgentPlatformStore['saveWorkflow']> {
    return this.access(true, (state) => state.saveWorkflow(...args));
  }
  getWorkflowDraft(
    ...args: Parameters<AgentPlatformStore['getWorkflowDraft']>
  ): ReturnType<AgentPlatformStore['getWorkflowDraft']> {
    if (args[2]) throw new Error('PostgreSQL transaction handles cannot be used with SQLite');
    return this.access(false, (state) => state.getWorkflowDraft(args[0], args[1]));
  }
  saveWorkflowDraft(
    ...args: Parameters<AgentPlatformStore['saveWorkflowDraft']>
  ): ReturnType<AgentPlatformStore['saveWorkflowDraft']> {
    return this.access(true, (state) => state.saveWorkflowDraft(...args));
  }
  getWorkflowEditorDocument(
    ...args: Parameters<AgentPlatformStore['getWorkflowEditorDocument']>
  ): ReturnType<AgentPlatformStore['getWorkflowEditorDocument']> {
    return this.access(false, (state) => state.getWorkflowEditorDocument(...args));
  }
  saveWorkflowEditorDocument(
    ...args: Parameters<AgentPlatformStore['saveWorkflowEditorDocument']>
  ): ReturnType<AgentPlatformStore['saveWorkflowEditorDocument']> {
    return this.access(true, (state) => state.saveWorkflowEditorDocument(...args));
  }
  insertWorkflowRevision(
    ...args: Parameters<AgentPlatformStore['insertWorkflowRevision']>
  ): ReturnType<AgentPlatformStore['insertWorkflowRevision']> {
    return this.access(true, (state) => state.insertWorkflowRevision(...args));
  }
  getWorkflowRevision(
    ...args: Parameters<AgentPlatformStore['getWorkflowRevision']>
  ): ReturnType<AgentPlatformStore['getWorkflowRevision']> {
    return this.access(false, (state) => state.getWorkflowRevision(...args));
  }
  listWorkflowRevisions(
    ...args: Parameters<AgentPlatformStore['listWorkflowRevisions']>
  ): ReturnType<AgentPlatformStore['listWorkflowRevisions']> {
    return this.access(false, (state) => state.listWorkflowRevisions(...args));
  }
  insertWorkflowSnapshot(
    ...args: Parameters<AgentPlatformStore['insertWorkflowSnapshot']>
  ): ReturnType<AgentPlatformStore['insertWorkflowSnapshot']> {
    return this.access(true, (state) => state.insertWorkflowSnapshot(...args));
  }
  findWorkflowSnapshot(
    ...args: Parameters<AgentPlatformStore['findWorkflowSnapshot']>
  ): ReturnType<AgentPlatformStore['findWorkflowSnapshot']> {
    return this.access(false, (state) => state.findWorkflowSnapshot(...args));
  }
  getWorkflowSnapshot(
    ...args: Parameters<AgentPlatformStore['getWorkflowSnapshot']>
  ): ReturnType<AgentPlatformStore['getWorkflowSnapshot']> {
    return this.access(false, (state) => state.getWorkflowSnapshot(...args));
  }
  insertAgentSnapshot(
    ...args: Parameters<AgentPlatformStore['insertAgentSnapshot']>
  ): ReturnType<AgentPlatformStore['insertAgentSnapshot']> {
    return this.access(true, (state) => state.insertAgentSnapshot(...args));
  }
  getAgentSnapshot(
    ...args: Parameters<AgentPlatformStore['getAgentSnapshot']>
  ): ReturnType<AgentPlatformStore['getAgentSnapshot']> {
    return this.access(false, (state) => state.getAgentSnapshot(...args));
  }
  purgeExpiredDebugSnapshots(
    ...args: Parameters<AgentPlatformStore['purgeExpiredDebugSnapshots']>
  ): ReturnType<AgentPlatformStore['purgeExpiredDebugSnapshots']> {
    return this.access(true, (state) => state.purgeExpiredDebugSnapshots(...args));
  }
  insertWorkflowCandidate(
    ...args: Parameters<AgentPlatformStore['insertWorkflowCandidate']>
  ): ReturnType<AgentPlatformStore['insertWorkflowCandidate']> {
    return this.access(true, (state) => state.insertWorkflowCandidate(...args));
  }
  findWorkflowCandidateByDigest(
    ...args: Parameters<AgentPlatformStore['findWorkflowCandidateByDigest']>
  ): ReturnType<AgentPlatformStore['findWorkflowCandidateByDigest']> {
    return this.access(false, (state) => state.findWorkflowCandidateByDigest(...args));
  }
  getWorkflowCandidate(
    ...args: Parameters<AgentPlatformStore['getWorkflowCandidate']>
  ): ReturnType<AgentPlatformStore['getWorkflowCandidate']> {
    return this.access(false, (state) => state.getWorkflowCandidate(...args));
  }
  listWorkflowCandidates(
    ...args: Parameters<AgentPlatformStore['listWorkflowCandidates']>
  ): ReturnType<AgentPlatformStore['listWorkflowCandidates']> {
    return this.access(false, (state) => state.listWorkflowCandidates(...args));
  }
  insertWorkflowEvidence(
    ...args: Parameters<AgentPlatformStore['insertWorkflowEvidence']>
  ): ReturnType<AgentPlatformStore['insertWorkflowEvidence']> {
    return this.access(true, (state) => state.insertWorkflowEvidence(...args));
  }
  listWorkflowEvidence(
    ...args: Parameters<AgentPlatformStore['listWorkflowEvidence']>
  ): ReturnType<AgentPlatformStore['listWorkflowEvidence']> {
    return this.access(false, (state) => state.listWorkflowEvidence(...args));
  }
  insertWorkflowDecision(
    ...args: Parameters<AgentPlatformStore['insertWorkflowDecision']>
  ): ReturnType<AgentPlatformStore['insertWorkflowDecision']> {
    return this.access(true, (state) => state.insertWorkflowDecision(...args));
  }
  getWorkflowDecision(
    ...args: Parameters<AgentPlatformStore['getWorkflowDecision']>
  ): ReturnType<AgentPlatformStore['getWorkflowDecision']> {
    return this.access(false, (state) => state.getWorkflowDecision(...args));
  }
  listWorkflowDecisionsForCandidate(
    ...args: Parameters<AgentPlatformStore['listWorkflowDecisionsForCandidate']>
  ): ReturnType<AgentPlatformStore['listWorkflowDecisionsForCandidate']> {
    return this.access(false, (state) => state.listWorkflowDecisionsForCandidate(...args));
  }
  commitWorkflowPublication(
    ...args: Parameters<AgentPlatformStore['commitWorkflowPublication']>
  ): ReturnType<AgentPlatformStore['commitWorkflowPublication']> {
    return this.access(true, (state) => state.commitWorkflowPublication(...args));
  }
  getWorkflowRelease(
    ...args: Parameters<AgentPlatformStore['getWorkflowRelease']>
  ): ReturnType<AgentPlatformStore['getWorkflowRelease']> {
    return this.access(false, (state) => state.getWorkflowRelease(...args));
  }
  listWorkflowReleases(
    ...args: Parameters<AgentPlatformStore['listWorkflowReleases']>
  ): ReturnType<AgentPlatformStore['listWorkflowReleases']> {
    return this.access(false, (state) => state.listWorkflowReleases(...args));
  }
  insertWorkflowReleaseRevocation(
    ...args: Parameters<AgentPlatformStore['insertWorkflowReleaseRevocation']>
  ): ReturnType<AgentPlatformStore['insertWorkflowReleaseRevocation']> {
    return this.access(true, (state) => state.insertWorkflowReleaseRevocation(...args));
  }
  getWorkflowReleaseRevocationForRelease(
    ...args: Parameters<AgentPlatformStore['getWorkflowReleaseRevocationForRelease']>
  ): ReturnType<AgentPlatformStore['getWorkflowReleaseRevocationForRelease']> {
    return this.access(false, (state) => state.getWorkflowReleaseRevocationForRelease(...args));
  }
  getWorkflowRuntimeRevision(
    ...args: Parameters<AgentPlatformStore['getWorkflowRuntimeRevision']>
  ): ReturnType<AgentPlatformStore['getWorkflowRuntimeRevision']> {
    return this.access(false, (state) => state.getWorkflowRuntimeRevision(...args));
  }
  getWorkflowRuntimeRevisionForRelease(
    ...args: Parameters<AgentPlatformStore['getWorkflowRuntimeRevisionForRelease']>
  ): ReturnType<AgentPlatformStore['getWorkflowRuntimeRevisionForRelease']> {
    return this.access(false, (state) => state.getWorkflowRuntimeRevisionForRelease(...args));
  }
  insertWorkflowDebugRevision(
    ...args: Parameters<AgentPlatformStore['insertWorkflowDebugRevision']>
  ): ReturnType<AgentPlatformStore['insertWorkflowDebugRevision']> {
    return this.access(true, (state) => state.insertWorkflowDebugRevision(...args));
  }
  getWorkflowDebugRevision(
    ...args: Parameters<AgentPlatformStore['getWorkflowDebugRevision']>
  ): ReturnType<AgentPlatformStore['getWorkflowDebugRevision']> {
    return this.access(false, (state) => state.getWorkflowDebugRevision(...args));
  }
  findWorkflowDebugRevisionByDigest(
    ...args: Parameters<AgentPlatformStore['findWorkflowDebugRevisionByDigest']>
  ): ReturnType<AgentPlatformStore['findWorkflowDebugRevisionByDigest']> {
    return this.access(false, (state) => state.findWorkflowDebugRevisionByDigest(...args));
  }
  insertConstructionRun(
    ...args: Parameters<AgentPlatformStore['insertConstructionRun']>
  ): ReturnType<AgentPlatformStore['insertConstructionRun']> {
    return this.access(true, (state) => state.insertConstructionRun(...args));
  }
  getConstructionRun(
    ...args: Parameters<AgentPlatformStore['getConstructionRun']>
  ): ReturnType<AgentPlatformStore['getConstructionRun']> {
    return this.access(false, (state) => state.getConstructionRun(...args));
  }
  findConstructionRunByIdempotencyKey(
    ...args: Parameters<AgentPlatformStore['findConstructionRunByIdempotencyKey']>
  ): ReturnType<AgentPlatformStore['findConstructionRunByIdempotencyKey']> {
    return this.access(false, (state) => state.findConstructionRunByIdempotencyKey(...args));
  }
  listConstructionRuns(
    ...args: Parameters<AgentPlatformStore['listConstructionRuns']>
  ): ReturnType<AgentPlatformStore['listConstructionRuns']> {
    return this.access(false, (state) => state.listConstructionRuns(...args));
  }
  beginConstructionRun(
    ...args: Parameters<AgentPlatformStore['beginConstructionRun']>
  ): ReturnType<AgentPlatformStore['beginConstructionRun']> {
    return this.access(true, (state) => state.beginConstructionRun(...args));
  }
  advanceConstructionRun(
    ...args: Parameters<AgentPlatformStore['advanceConstructionRun']>
  ): ReturnType<AgentPlatformStore['advanceConstructionRun']> {
    return this.access(true, (state) => state.advanceConstructionRun(...args));
  }
  completeConstructionRun(
    ...args: Parameters<AgentPlatformStore['completeConstructionRun']>
  ): ReturnType<AgentPlatformStore['completeConstructionRun']> {
    return this.access(true, (state) => state.completeConstructionRun(...args));
  }
  releaseConstructionForRetry(
    ...args: Parameters<AgentPlatformStore['releaseConstructionForRetry']>
  ): ReturnType<AgentPlatformStore['releaseConstructionForRetry']> {
    return this.access(true, (state) => state.releaseConstructionForRetry(...args));
  }
  insertConstructionInput(
    ...args: Parameters<AgentPlatformStore['insertConstructionInput']>
  ): ReturnType<AgentPlatformStore['insertConstructionInput']> {
    return this.access(true, (state) => state.insertConstructionInput(...args));
  }
  getConstructionInput(
    ...args: Parameters<AgentPlatformStore['getConstructionInput']>
  ): ReturnType<AgentPlatformStore['getConstructionInput']> {
    return this.access(false, (state) => state.getConstructionInput(...args));
  }
  persistConstructionConversion(
    ...args: Parameters<AgentPlatformStore['persistConstructionConversion']>
  ): ReturnType<AgentPlatformStore['persistConstructionConversion']> {
    return this.access(true, (state) => state.persistConstructionConversion(...args));
  }
  getConstructionConversion(
    ...args: Parameters<AgentPlatformStore['getConstructionConversion']>
  ): ReturnType<AgentPlatformStore['getConstructionConversion']> {
    return this.access(false, (state) => state.getConstructionConversion(...args));
  }
  appendConstructionStep(
    ...args: Parameters<AgentPlatformStore['appendConstructionStep']>
  ): ReturnType<AgentPlatformStore['appendConstructionStep']> {
    return this.access(true, (state) => state.appendConstructionStep(...args));
  }
  listConstructionSteps(
    ...args: Parameters<AgentPlatformStore['listConstructionSteps']>
  ): ReturnType<AgentPlatformStore['listConstructionSteps']> {
    return this.access(false, (state) => state.listConstructionSteps(...args));
  }
  createOrGetSourceSnapshot(
    ...args: Parameters<AgentPlatformStore['createOrGetSourceSnapshot']>
  ): ReturnType<AgentPlatformStore['createOrGetSourceSnapshot']> {
    return this.access(true, (state) => state.createOrGetSourceSnapshot(...args));
  }
  insertCandidateSourceBinding(
    ...args: Parameters<AgentPlatformStore['insertCandidateSourceBinding']>
  ): ReturnType<AgentPlatformStore['insertCandidateSourceBinding']> {
    return this.access(true, (state) => state.insertCandidateSourceBinding(...args));
  }
  getCandidateSourceBindingByRun(
    ...args: Parameters<AgentPlatformStore['getCandidateSourceBindingByRun']>
  ): ReturnType<AgentPlatformStore['getCandidateSourceBindingByRun']> {
    return this.access(false, (state) => state.getCandidateSourceBindingByRun(...args));
  }
  createOrGetArtifactRevision(
    ...args: Parameters<AgentPlatformStore['createOrGetArtifactRevision']>
  ): ReturnType<AgentPlatformStore['createOrGetArtifactRevision']> {
    return this.access(true, (state) => state.createOrGetArtifactRevision(...args));
  }
  insertConstructionArtifactBinding(
    ...args: Parameters<AgentPlatformStore['insertConstructionArtifactBinding']>
  ): ReturnType<AgentPlatformStore['insertConstructionArtifactBinding']> {
    return this.access(true, (state) => state.insertConstructionArtifactBinding(...args));
  }
  getArtifactRevisionForConstruction(
    ...args: Parameters<AgentPlatformStore['getArtifactRevisionForConstruction']>
  ): ReturnType<AgentPlatformStore['getArtifactRevisionForConstruction']> {
    return this.access(false, (state) => state.getArtifactRevisionForConstruction(...args));
  }
  insertCandidateArtifactBinding(
    ...args: Parameters<AgentPlatformStore['insertCandidateArtifactBinding']>
  ): ReturnType<AgentPlatformStore['insertCandidateArtifactBinding']> {
    return this.access(true, (state) => state.insertCandidateArtifactBinding(...args));
  }
  createOrGetPluginDefinition(
    ...args: Parameters<AgentPlatformStore['createOrGetPluginDefinition']>
  ): ReturnType<AgentPlatformStore['createOrGetPluginDefinition']> {
    return this.access(true, (state) => state.createOrGetPluginDefinition(...args));
  }
  getPluginDefinitionByDigest(
    ...args: Parameters<AgentPlatformStore['getPluginDefinitionByDigest']>
  ): ReturnType<AgentPlatformStore['getPluginDefinitionByDigest']> {
    return this.access(false, (state) => state.getPluginDefinitionByDigest(...args));
  }
  createOrGetPluginProviderRevision(
    ...args: Parameters<AgentPlatformStore['createOrGetPluginProviderRevision']>
  ): ReturnType<AgentPlatformStore['createOrGetPluginProviderRevision']> {
    return this.access(true, (state) => state.createOrGetPluginProviderRevision(...args));
  }
  getPluginProviderRevision(
    ...args: Parameters<AgentPlatformStore['getPluginProviderRevision']>
  ): ReturnType<AgentPlatformStore['getPluginProviderRevision']> {
    return this.access(false, (state) => state.getPluginProviderRevision(...args));
  }
  createOrGetPluginResolution(
    ...args: Parameters<AgentPlatformStore['createOrGetPluginResolution']>
  ): ReturnType<AgentPlatformStore['createOrGetPluginResolution']> {
    return this.access(true, (state) => state.createOrGetPluginResolution(...args));
  }
  createOrGetPluginResolutionsBatch(
    ...args: Parameters<AgentPlatformStore['createOrGetPluginResolutionsBatch']>
  ): ReturnType<AgentPlatformStore['createOrGetPluginResolutionsBatch']> {
    return this.access(true, (state) => state.createOrGetPluginResolutionsBatch(...args));
  }
  listPluginResolutions(
    ...args: Parameters<AgentPlatformStore['listPluginResolutions']>
  ): ReturnType<AgentPlatformStore['listPluginResolutions']> {
    return this.access(false, (state) => state.listPluginResolutions(...args));
  }
  createOrGetWorkflowPluginResolutionsBatch(
    ...args: Parameters<AgentPlatformStore['createOrGetWorkflowPluginResolutionsBatch']>
  ): ReturnType<AgentPlatformStore['createOrGetWorkflowPluginResolutionsBatch']> {
    return this.access(true, (state) => state.createOrGetWorkflowPluginResolutionsBatch(...args));
  }
  listWorkflowPluginResolutions(
    ...args: Parameters<AgentPlatformStore['listWorkflowPluginResolutions']>
  ): ReturnType<AgentPlatformStore['listWorkflowPluginResolutions']> {
    return this.access(false, (state) => state.listWorkflowPluginResolutions(...args));
  }
  createOrGetCandidateConfigurationResolution(
    ...args: Parameters<AgentPlatformStore['createOrGetCandidateConfigurationResolution']>
  ): ReturnType<AgentPlatformStore['createOrGetCandidateConfigurationResolution']> {
    return this.access(true, (state) => state.createOrGetCandidateConfigurationResolution(...args));
  }
  getCandidateConfigurationResolution(
    ...args: Parameters<AgentPlatformStore['getCandidateConfigurationResolution']>
  ): ReturnType<AgentPlatformStore['getCandidateConfigurationResolution']> {
    return this.access(false, (state) => state.getCandidateConfigurationResolution(...args));
  }
  getCandidateArtifactRevision(
    ...args: Parameters<AgentPlatformStore['getCandidateArtifactRevision']>
  ): ReturnType<AgentPlatformStore['getCandidateArtifactRevision']> {
    return this.access(false, (state) => state.getCandidateArtifactRevision(...args));
  }
  getInstallationConfiguration(
    ...args: Parameters<AgentPlatformStore['getInstallationConfiguration']>
  ): ReturnType<AgentPlatformStore['getInstallationConfiguration']> {
    return this.access(false, (state) => state.getInstallationConfiguration(...args));
  }
  putInstallationConfiguration(
    ...args: Parameters<AgentPlatformStore['putInstallationConfiguration']>
  ): ReturnType<AgentPlatformStore['putInstallationConfiguration']> {
    return this.access(true, (state) => state.putInstallationConfiguration(...args));
  }
  createOrGetEvidence(
    ...args: Parameters<AgentPlatformStore['createOrGetEvidence']>
  ): ReturnType<AgentPlatformStore['createOrGetEvidence']> {
    return this.access(true, (state) => state.createOrGetEvidence(...args));
  }
  findEvidenceByDigest(
    ...args: Parameters<AgentPlatformStore['findEvidenceByDigest']>
  ): ReturnType<AgentPlatformStore['findEvidenceByDigest']> {
    return this.access(false, (state) => state.findEvidenceByDigest(...args));
  }
  listEvidenceForEvaluation(
    ...args: Parameters<AgentPlatformStore['listEvidenceForEvaluation']>
  ): ReturnType<AgentPlatformStore['listEvidenceForEvaluation']> {
    return this.access(false, (state) => state.listEvidenceForEvaluation(...args));
  }
  listEvidence(
    ...args: Parameters<AgentPlatformStore['listEvidence']>
  ): ReturnType<AgentPlatformStore['listEvidence']> {
    return this.access(false, (state) => state.listEvidence(...args));
  }
}
