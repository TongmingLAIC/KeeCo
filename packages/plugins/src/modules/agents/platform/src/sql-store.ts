import {
  applyDomainMigrations,
  defineTable,
  sqliteCommitFence,
  sqliteEngine,
  type EngineStatement,
  type EngineValue
} from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage';
import { openSqliteAuthorizationAuditStore } from '@keeco/identity';
import type { AgentAuthoringSnapshotRecord } from './agent-debug.js';
import type {
  InstallationConfigurationBinding,
  InstallationDesiredConfigurationRecord
} from './installation-configuration.js';
import {
  decodeAgentDebugPluginSeal,
  decodePluginProviderRevisionSnapshot,
  decodePluginResolutionSnapshot,
  encodeAgentDebugPluginSeal,
  encodePluginProviderRevisionSnapshot,
  encodePluginResolutionSnapshot,
  type PluginDefinitionRecord,
  type PluginProviderRevisionRecord,
  type PluginResolutionRecord
} from './plugin-resolution.js';
import type { AgentSpec } from './spec.js';
import { assetAuthoringI18nBackupTable } from './draft-text.js';
import {
  sqliteWorkflowInstallationStatements,
  sqliteWorkflowTableStatements,
  workflowTables
} from './sql-workflow-store.js';
import { SqlAgentStore, type SqlAgentMethods } from './sql-agent-store.js';
import { agentTables, sqliteAgentTableStatements } from './sql-agent-tables.js';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError } from './types.js';
import type { WorkflowDebugRuntimeRevisionRecord } from './workflow-debug.js';

export const agentAuthoringSnapshotsTable = defineTable({
  name: 'agent_authoring_snapshots',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    purpose: { type: 'text' },
    behavior_digest: { type: 'text' },
    authority_digest: { type: 'text' },
    workflow_bindings: { type: 'json' },
    view_digest: { type: 'text' },
    canonical_spec: { type: 'json', nullable: true },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    capability_resolutions: { type: 'json' }
  }
});

export const workflowDebugRuntimeRevisionsTable = defineTable({
  name: 'workflow_debug_runtime_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    snapshot_id: { type: 'text' },
    behavior_digest: { type: 'text' },
    revision_digest: { type: 'text' },
    plan_digest: { type: 'text' },
    triggers: { type: 'json' },
    environment_id: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    expires_at: { type: 'timestamp' },
    candidate_id: { type: 'text', nullable: true },
    plugin_resolution_digests: { type: 'json' }
  },
  unique: [['tenant_id', 'revision_digest']],
  indexes: [
    {
      name: 'workflow_debug_revisions_workflow',
      columns: ['tenant_id', 'workflow_id', 'created_at']
    }
  ]
});

export const agentInstallationConfigurationsTable = defineTable({
  name: 'agent_installation_configurations',
  columns: {
    tenant_id: { type: 'text' },
    installation_id: { type: 'text' },
    environment_id: { type: 'text' },
    generation: { type: 'integer' },
    spec_digest: { type: 'text' },
    configuration: { type: 'json' },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'installation_id', 'environment_id']]
});

export const pluginDefinitionsTable = defineTable({
  name: 'plugin_definitions',
  columns: {
    id: { type: 'text', primaryKey: true },
    key: { type: 'text' },
    interface_schema_digest: { type: 'text' },
    operations: { type: 'json' },
    revision_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['revision_digest']],
  indexes: [{ name: 'plugin_definitions_key', columns: ['key', 'created_at', 'id'] }]
});

export const pluginProviderRevisionsTable = defineTable({
  name: 'plugin_provider_revisions',
  columns: {
    tenant_id: { type: 'text' },
    id: { type: 'text' },
    plugin_definition_id: { type: 'text' },
    source_id: { type: 'text' },
    source_revision_id: { type: 'text' },
    source_revision_digest: { type: 'text' },
    provider_kind: { type: 'text' },
    provider_protocol: { type: 'text' },
    snapshot: { type: 'json' },
    revision_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'revision_digest']
  ]
});

export const pluginResolutionsTable = defineTable({
  name: 'plugin_resolutions',
  columns: {
    tenant_id: { type: 'text' },
    id: { type: 'text' },
    agent_id: { type: 'text' },
    candidate_id: { type: 'text' },
    binding_id: { type: 'text' },
    provider_revision_id: { type: 'text' },
    snapshot: { type: 'json' },
    resolution_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'candidate_id', 'binding_id'],
    ['tenant_id', 'resolution_digest']
  ],
  indexes: [
    {
      name: 'plugin_resolutions_candidate',
      columns: ['tenant_id', 'candidate_id', 'binding_id']
    }
  ]
});

export const agentPlatformTables = [
  agentAuthoringSnapshotsTable,
  workflowDebugRuntimeRevisionsTable,
  agentInstallationConfigurationsTable,
  pluginDefinitionsTable,
  pluginProviderRevisionsTable,
  pluginResolutionsTable,
  ...workflowTables,
  assetAuthoringI18nBackupTable,
  ...agentTables
] as const;

type Row = Record<string, EngineValue>;

const iso = (value: Date | string): string =>
  (value instanceof Date ? value : new Date(value)).toISOString();
const instant = (value: EngineValue | undefined): Date => new Date(String(value));
const parsed = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? null : JSON.parse(String(value));

/** The insert of one record, shared by the store and the SQLite checkpoint migration. */
export const agentPlatformRowInserts = {
  agentSnapshot(snapshot: AgentAuthoringSnapshotRecord): EngineStatement {
    return {
      sql: `INSERT INTO agent_authoring_snapshots
         (id, tenant_id, agent_id, purpose, behavior_digest, authority_digest,
          workflow_bindings, capability_resolutions, view_digest, canonical_spec,
          created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        snapshot.id,
        snapshot.tenantId,
        snapshot.agentId,
        snapshot.purpose,
        snapshot.behaviorDigest,
        snapshot.authorityDigest,
        JSON.stringify(snapshot.workflowBindings),
        JSON.stringify(snapshot.capabilityResolutions.map(encodeAgentDebugPluginSeal)),
        snapshot.viewDigest,
        snapshot.canonicalSpec !== undefined ? JSON.stringify(snapshot.canonicalSpec) : null,
        snapshot.createdBy,
        iso(snapshot.createdAt)
      ]
    };
  },
  workflowDebugRevision(revision: WorkflowDebugRuntimeRevisionRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_debug_runtime_revisions
         (id, tenant_id, workflow_id, snapshot_id, behavior_digest, revision_digest,
          plan_digest, triggers, environment_id, created_by, created_at, expires_at, candidate_id,
          plugin_resolution_digests)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        revision.id,
        revision.tenantId,
        revision.workflowId,
        revision.snapshotId,
        revision.behaviorDigest,
        revision.revisionDigest,
        revision.planDigest,
        JSON.stringify(revision.triggers),
        revision.environmentId,
        revision.createdBy,
        iso(revision.createdAt),
        iso(revision.expiresAt),
        revision.candidateId ?? null,
        JSON.stringify(revision.pluginResolutionDigests ?? [])
      ]
    };
  },
  installationConfiguration(desired: InstallationDesiredConfigurationRecord): EngineStatement {
    return {
      sql: `INSERT INTO agent_installation_configurations
         (tenant_id, installation_id, environment_id, generation, spec_digest, configuration,
          created_by, updated_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      params: [
        desired.tenantId,
        desired.installationId,
        desired.environmentId,
        desired.generation,
        desired.specDigest,
        JSON.stringify(encodeInstallationConfigurationBindings(desired.configuration)),
        desired.createdBy,
        desired.updatedBy,
        iso(desired.createdAt),
        iso(desired.updatedAt)
      ]
    };
  },
  pluginDefinition(definition: PluginDefinitionRecord): EngineStatement {
    return {
      sql: `INSERT INTO plugin_definitions
         (id, key, interface_schema_digest, operations, revision_digest, created_by, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      params: [
        definition.id,
        definition.key,
        definition.interfaceSchemaDigest,
        JSON.stringify(definition.operations),
        definition.revisionDigest,
        definition.createdBy,
        iso(definition.createdAt)
      ]
    };
  },
  pluginProviderRevision(provider: PluginProviderRevisionRecord): EngineStatement {
    return {
      sql: `INSERT INTO plugin_provider_revisions
         (tenant_id, id, plugin_definition_id, source_id, source_revision_id,
          source_revision_digest, provider_kind, provider_protocol, snapshot, revision_digest,
          created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        provider.tenantId,
        provider.id,
        provider.pluginDefinitionId,
        provider.sourceId,
        provider.sourceRevisionId,
        provider.sourceRevisionDigest,
        provider.kind,
        provider.protocol,
        JSON.stringify(encodePluginProviderRevisionSnapshot(provider)),
        provider.revisionDigest,
        provider.createdBy,
        iso(provider.createdAt)
      ]
    };
  },
  pluginResolution(resolution: PluginResolutionRecord): EngineStatement {
    return {
      sql: `INSERT INTO plugin_resolutions
         (tenant_id, id, agent_id, candidate_id, binding_id, provider_revision_id,
          snapshot, resolution_digest, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      params: [
        resolution.tenantId,
        resolution.id,
        resolution.agentId,
        resolution.candidateId,
        resolution.bindingId,
        resolution.providerRevisionId,
        JSON.stringify(encodePluginResolutionSnapshot(resolution)),
        resolution.resolutionDigest,
        resolution.createdBy,
        iso(resolution.createdAt)
      ]
    };
  }
};

/** Unique keys are spelled out because SQLite needs the conflict target an upsert names. */
const insertIgnoring = (statement: EngineStatement, target: string): EngineStatement => ({
  ...statement,
  sql: `${statement.sql} ON CONFLICT (${target}) DO NOTHING RETURNING *`
});

export type SqlAgentPlatformMethods = SqlAgentMethods &
  Pick<
    AgentPlatformStore,
    | 'insertAgentSnapshot'
    | 'getAgentSnapshot'
    | 'purgeExpiredDebugSnapshots'
    | 'insertWorkflowDebugRevision'
    | 'getWorkflowDebugRevision'
    | 'findWorkflowDebugRevisionByDigest'
    | 'getInstallationConfiguration'
    | 'putInstallationConfiguration'
    | 'createOrGetPluginDefinition'
    | 'getPluginDefinitionByDigest'
    | 'createOrGetPluginProviderRevision'
    | 'getPluginProviderRevision'
    | 'createOrGetPluginResolution'
    | 'createOrGetPluginResolutionsBatch'
    | 'listPluginResolutions'
  >;

/** The whole Agent platform store, on whichever engine the host supplies. */
export class SqlAgentPlatformStore extends SqlAgentStore implements AgentPlatformStore {
  async insertAgentSnapshot(snapshot: AgentAuthoringSnapshotRecord): Promise<void> {
    const { sql, params } = agentPlatformRowInserts.agentSnapshot(snapshot);
    await this.engine.query(sql, params);
  }

  async getAgentSnapshot(
    tenantId: string,
    id: string
  ): Promise<AgentAuthoringSnapshotRecord | null> {
    const row = (
      await this.engine.query(
        'SELECT * FROM agent_authoring_snapshots WHERE tenant_id = ? AND id = ?',
        [tenantId, id]
      )
    ).rows[0];
    return row ? toAgentSnapshot(row) : null;
  }

  async purgeExpiredDebugSnapshots(input: {
    tenantId: string;
    now: Date;
    admissionWindowMs: number;
    isReferenced: (snapshotId: string) => Promise<boolean>;
    limit?: number;
  }): Promise<number> {
    const cutoff = new Date(input.now.getTime() - input.admissionWindowMs).toISOString();
    // The retention predicate decides per snapshot, so a referenced one always survives.
    const { rows } = await this.engine.query(
      `SELECT id FROM agent_authoring_snapshots
       WHERE tenant_id = ? AND purpose = 'debug' AND created_at < ?
       ORDER BY created_at LIMIT ?`,
      [input.tenantId, cutoff, Math.max(1, input.limit ?? 100)]
    );
    let purged = 0;
    for (const row of rows) {
      const id = String(row['id']);
      if (await input.isReferenced(id)) continue;
      await this.engine.query(
        'DELETE FROM agent_authoring_snapshots WHERE tenant_id = ? AND id = ?',
        [input.tenantId, id]
      );
      purged += 1;
    }
    return purged;
  }

  async insertWorkflowDebugRevision(
    revision: WorkflowDebugRuntimeRevisionRecord
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const { sql, params } = insertIgnoring(
      agentPlatformRowInserts.workflowDebugRevision(revision),
      'tenant_id, revision_digest'
    );
    const row = (await this.engine.query(sql, params)).rows[0];
    return row ? toWorkflowDebugRevision(row) : null;
  }

  async getWorkflowDebugRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const row = (
      await this.engine.query(
        'SELECT * FROM workflow_debug_runtime_revisions WHERE tenant_id = ? AND id = ?',
        [tenantId, id]
      )
    ).rows[0];
    return row ? toWorkflowDebugRevision(row) : null;
  }

  async findWorkflowDebugRevisionByDigest(
    tenantId: string,
    revisionDigest: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const row = (
      await this.engine.query(
        'SELECT * FROM workflow_debug_runtime_revisions WHERE tenant_id = ? AND revision_digest = ?',
        [tenantId, revisionDigest]
      )
    ).rows[0];
    return row ? toWorkflowDebugRevision(row) : null;
  }

  async getInstallationConfiguration(
    tenantId: string,
    installationId: string,
    environmentId: string
  ): Promise<InstallationDesiredConfigurationRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT * FROM agent_installation_configurations
         WHERE tenant_id = ? AND installation_id = ? AND environment_id = ?`,
        [tenantId, installationId, environmentId]
      )
    ).rows[0];
    return row ? toInstallationDesiredConfiguration(row) : null;
  }

  /** Generation CAS: the first write expects 0, and every write advances by exactly one. */
  async putInstallationConfiguration(
    desired: InstallationDesiredConfigurationRecord,
    expectedGeneration: number
  ): Promise<void> {
    let written = false;
    if (desired.generation === expectedGeneration + 1) {
      if (expectedGeneration === 0) {
        const { sql, params } = insertIgnoring(
          agentPlatformRowInserts.installationConfiguration(desired),
          'tenant_id, installation_id, environment_id'
        );
        written = (await this.engine.query(sql, params)).rows.length === 1;
      } else {
        const { changes } = await this.engine.query(
          `UPDATE agent_installation_configurations
           SET generation = ?, spec_digest = ?, configuration = ?, updated_by = ?, updated_at = ?
           WHERE tenant_id = ? AND installation_id = ? AND environment_id = ? AND generation = ?`,
          [
            desired.generation,
            desired.specDigest,
            JSON.stringify(encodeInstallationConfigurationBindings(desired.configuration)),
            desired.updatedBy,
            iso(desired.updatedAt),
            desired.tenantId,
            desired.installationId,
            desired.environmentId,
            expectedGeneration
          ]
        );
        written = changes === 1;
      }
    }
    if (!written) {
      const current = await this.getInstallationConfiguration(
        desired.tenantId,
        desired.installationId,
        desired.environmentId
      );
      throw new AgentPlatformError(
        'installation_configuration_generation_conflict',
        `expected generation ${expectedGeneration}, current is ${current?.generation ?? 0}`
      );
    }
  }

  async createOrGetPluginDefinition(
    definition: PluginDefinitionRecord
  ): Promise<{ definition: PluginDefinitionRecord; created: boolean }> {
    const { sql, params } = insertIgnoring(
      agentPlatformRowInserts.pluginDefinition(definition),
      'revision_digest'
    );
    const inserted = (await this.engine.query(sql, params)).rows[0];
    if (inserted) return { definition: toPluginDefinition(inserted), created: true };
    const existing = await this.getPluginDefinitionByDigest(definition.revisionDigest);
    if (!existing)
      throw new AgentPlatformError('plugin_invalid', 'plugin definition replay lookup failed');
    return { definition: existing, created: false };
  }

  async getPluginDefinitionByDigest(digest: string): Promise<PluginDefinitionRecord | null> {
    const row = (
      await this.engine.query('SELECT * FROM plugin_definitions WHERE revision_digest = ?', [
        digest
      ])
    ).rows[0];
    return row ? toPluginDefinition(row) : null;
  }

  async createOrGetPluginProviderRevision(
    provider: PluginProviderRevisionRecord
  ): Promise<{ provider: PluginProviderRevisionRecord; created: boolean }> {
    const { sql, params } = insertIgnoring(
      agentPlatformRowInserts.pluginProviderRevision(provider),
      'tenant_id, revision_digest'
    );
    const inserted = (await this.engine.query(sql, params)).rows[0];
    if (inserted) return { provider: toPluginProviderRevision(inserted), created: true };
    const row = (
      await this.engine.query(
        'SELECT * FROM plugin_provider_revisions WHERE tenant_id = ? AND revision_digest = ?',
        [provider.tenantId, provider.revisionDigest]
      )
    ).rows[0];
    if (!row)
      throw new AgentPlatformError('plugin_invalid', 'plugin provider replay lookup failed');
    return { provider: toPluginProviderRevision(row), created: false };
  }

  async getPluginProviderRevision(
    tenantId: string,
    id: string
  ): Promise<PluginProviderRevisionRecord | null> {
    const row = (
      await this.engine.query(
        'SELECT * FROM plugin_provider_revisions WHERE tenant_id = ? AND id = ?',
        [tenantId, id]
      )
    ).rows[0];
    return row ? toPluginProviderRevision(row) : null;
  }

  async createOrGetPluginResolution(
    resolution: PluginResolutionRecord
  ): Promise<{ resolution: PluginResolutionRecord; created: boolean }> {
    return this.engine.transact(async (tx) => {
      await tx.lock(candidateResolutionsLock(resolution.tenantId, resolution.candidateId));
      const { sql, params } = insertIgnoring(
        agentPlatformRowInserts.pluginResolution(resolution),
        'tenant_id, candidate_id, binding_id'
      );
      const inserted = (await tx.query(sql, params)).rows[0];
      if (inserted) return { resolution: toPluginResolution(inserted), created: true };
      const row = (
        await tx.query(
          `SELECT * FROM plugin_resolutions
           WHERE tenant_id = ? AND candidate_id = ? AND binding_id = ?`,
          [resolution.tenantId, resolution.candidateId, resolution.bindingId]
        )
      ).rows[0];
      if (!row)
        throw new AgentPlatformError('plugin_invalid', 'plugin resolution replay lookup failed');
      return { resolution: toPluginResolution(row), created: false };
    });
  }

  async createOrGetPluginResolutionsBatch(
    resolutions: readonly PluginResolutionRecord[]
  ): Promise<PluginResolutionRecord[]> {
    if (resolutions.length === 0) return [];
    const { tenantId, candidateId } = resolutions[0]!;
    const requested = new Map<string, PluginResolutionRecord>();
    const ids = new Set<string>();
    for (const resolution of resolutions) {
      if (
        resolution.tenantId !== tenantId ||
        resolution.candidateId !== candidateId ||
        requested.has(resolution.bindingId) ||
        ids.has(resolution.id)
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Candidate plugin resolution set is inconsistent.'
        );
      requested.set(resolution.bindingId, resolution);
      ids.add(resolution.id);
    }
    const stored = await this.engine.transact(async (tx) => {
      // Every writer of a candidate's resolutions holds this key, so the set read below is complete.
      await tx.lock(candidateResolutionsLock(tenantId, candidateId));
      const existing = (
        await tx.query(
          'SELECT * FROM plugin_resolutions WHERE tenant_id = ? AND candidate_id = ?',
          [tenantId, candidateId]
        )
      ).rows.map(toPluginResolution);
      if (existing.length > 0) {
        if (
          existing.length !== requested.size ||
          existing.some(
            (resolution) =>
              requested.get(resolution.bindingId)?.resolutionDigest !== resolution.resolutionDigest
          )
        )
          throw new AgentPlatformError(
            'plugin_resolution_binding_conflict',
            'Candidate plugin resolution set conflicts with stored content.'
          );
        return existing;
      }
      const inserted: PluginResolutionRecord[] = [];
      for (const resolution of resolutions) {
        const { sql, params } = agentPlatformRowInserts.pluginResolution(resolution);
        const row = (await tx.query(`${sql} RETURNING *`, params)).rows[0]!;
        inserted.push(toPluginResolution(row));
      }
      return inserted;
    });
    return stored.sort((a, b) => a.bindingId.localeCompare(b.bindingId));
  }

  async listPluginResolutions(
    tenantId: string,
    candidateId: string
  ): Promise<PluginResolutionRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM plugin_resolutions
       WHERE tenant_id = ? AND candidate_id = ?
       ORDER BY binding_id, provider_revision_id, id`,
      [tenantId, candidateId]
    );
    return rows.map(toPluginResolution);
  }
}

/** The same key the earlier PostgreSQL writers hashed for their advisory lock. */
const candidateResolutionsLock = (tenantId: string, candidateId: string): string =>
  JSON.stringify(['candidate-plugin-resolutions', tenantId, candidateId]);

/** Empty value and secretRef keys are omitted from the stored bindings. */
const encodeInstallationConfigurationBindings = (
  bindings: readonly InstallationConfigurationBinding[]
): Record<string, string>[] =>
  bindings.map((binding) => ({
    name: binding.name,
    ...(binding.value !== '' ? { value: binding.value } : {}),
    ...(binding.secretRef !== '' ? { secretRef: binding.secretRef } : {})
  }));

const toAgentSnapshot = (row: Row): AgentAuthoringSnapshotRecord => {
  const tenantId = String(row['tenant_id']);
  const agentId = String(row['agent_id']);
  const id = String(row['id']);
  return {
    id,
    tenantId,
    agentId,
    purpose: row['purpose'] as AgentAuthoringSnapshotRecord['purpose'],
    behaviorDigest: String(row['behavior_digest']),
    authorityDigest: String(row['authority_digest']),
    workflowBindings: (parsed(row['workflow_bindings']) ?? []) as Record<string, unknown>[],
    capabilityResolutions: ((parsed(row['capability_resolutions']) ?? []) as unknown[]).map(
      (seal) => decodeAgentDebugPluginSeal(seal, { tenantId, agentId, snapshotId: id })
    ),
    viewDigest: String(row['view_digest']),
    canonicalSpec: (parsed(row['canonical_spec']) ?? undefined) as AgentSpec | undefined,
    createdBy: String(row['created_by']),
    createdAt: instant(row['created_at'])
  };
};

const toWorkflowDebugRevision = (row: Row): WorkflowDebugRuntimeRevisionRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  snapshotId: String(row['snapshot_id']),
  behaviorDigest: String(row['behavior_digest']),
  revisionDigest: String(row['revision_digest']),
  planDigest: String(row['plan_digest']),
  triggers: parsed(row['triggers']) as WorkflowDebugRuntimeRevisionRecord['triggers'],
  environmentId: String(row['environment_id']),
  ...(row['candidate_id']
    ? {
        candidateId: String(row['candidate_id']),
        pluginResolutionDigests: parsed(row['plugin_resolution_digests']) as string[]
      }
    : {}),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at']),
  expiresAt: instant(row['expires_at'])
});

const toInstallationDesiredConfiguration = (row: Row): InstallationDesiredConfigurationRecord => {
  const raw = parsed(row['configuration']);
  const bindings: InstallationConfigurationBinding[] = Array.isArray(raw)
    ? raw.map((entry) => ({
        name: String((entry as Record<string, unknown>)['name'] ?? ''),
        value: String((entry as Record<string, unknown>)['value'] ?? ''),
        secretRef: String((entry as Record<string, unknown>)['secretRef'] ?? '')
      }))
    : [];
  return {
    tenantId: String(row['tenant_id']),
    installationId: String(row['installation_id']),
    environmentId: String(row['environment_id']),
    generation: Number(row['generation']),
    specDigest: String(row['spec_digest']),
    configuration: bindings,
    createdBy: String(row['created_by']),
    updatedBy: String(row['updated_by']),
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  };
};

const toPluginDefinition = (row: Row): PluginDefinitionRecord => ({
  id: String(row['id']),
  key: String(row['key']),
  interfaceSchemaDigest: String(row['interface_schema_digest']),
  operations: parsed(row['operations']) as string[],
  revisionDigest: String(row['revision_digest']),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

// A provider stays unrevoked: no write path revokes a provider revision.
const toPluginProviderRevision = (row: Row): PluginProviderRevisionRecord =>
  decodePluginProviderRevisionSnapshot(parsed(row['snapshot']), {
    tenantId: String(row['tenant_id']),
    id: String(row['id']),
    revisionDigest: String(row['revision_digest']),
    revoked: false,
    createdBy: String(row['created_by']),
    createdAt: instant(row['created_at'])
  });

const toPluginResolution = (row: Row): PluginResolutionRecord =>
  decodePluginResolutionSnapshot(parsed(row['snapshot']), {
    id: String(row['id']),
    resolutionDigest: String(row['resolution_digest']),
    createdBy: String(row['created_by']),
    createdAt: instant(row['created_at'])
  });

/** A SQLite host creates these tables when it opens; the Web host's come from `migrations/`. */
export async function openSqliteAgentPlatformTables(
  database: SqliteDatabase
): Promise<SqlAgentPlatformStore> {
  await applyDomainMigrations(database, 'agent-platform-tables', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE agent_authoring_snapshots(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,agent_id TEXT NOT NULL,purpose TEXT NOT NULL,behavior_digest TEXT NOT NULL,authority_digest TEXT NOT NULL,workflow_bindings TEXT NOT NULL,view_digest TEXT NOT NULL,canonical_spec TEXT,created_by TEXT NOT NULL,created_at TEXT NOT NULL,capability_resolutions TEXT NOT NULL)`
        },
        {
          sql: 'CREATE INDEX agent_authoring_snapshots_purge ON agent_authoring_snapshots(tenant_id,purpose,created_at)'
        },
        {
          sql: `CREATE TABLE workflow_debug_runtime_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,behavior_digest TEXT NOT NULL,revision_digest TEXT NOT NULL,plan_digest TEXT NOT NULL,triggers TEXT NOT NULL,environment_id TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,candidate_id TEXT,plugin_resolution_digests TEXT NOT NULL,UNIQUE(tenant_id,revision_digest))`
        },
        {
          sql: 'CREATE INDEX workflow_debug_revisions_workflow ON workflow_debug_runtime_revisions(tenant_id,workflow_id,created_at)'
        },
        {
          sql: `CREATE TABLE agent_installation_configurations(tenant_id TEXT NOT NULL,installation_id TEXT NOT NULL,environment_id TEXT NOT NULL,generation INTEGER NOT NULL,spec_digest TEXT NOT NULL,configuration TEXT NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,installation_id,environment_id))`
        },
        {
          sql: `CREATE TABLE plugin_definitions(id TEXT PRIMARY KEY,key TEXT NOT NULL,interface_schema_digest TEXT NOT NULL,operations TEXT NOT NULL,revision_digest TEXT NOT NULL UNIQUE,created_by TEXT NOT NULL,created_at TEXT NOT NULL)`
        },
        {
          sql: 'CREATE INDEX plugin_definitions_key ON plugin_definitions(key,created_at,id)'
        },
        {
          sql: `CREATE TABLE plugin_provider_revisions(tenant_id TEXT NOT NULL,id TEXT NOT NULL,plugin_definition_id TEXT NOT NULL,source_id TEXT NOT NULL,source_revision_id TEXT NOT NULL,source_revision_digest TEXT NOT NULL,provider_kind TEXT NOT NULL,provider_protocol TEXT NOT NULL,snapshot TEXT NOT NULL,revision_digest TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,revision_digest))`
        },
        {
          sql: `CREATE TABLE plugin_resolutions(tenant_id TEXT NOT NULL,id TEXT NOT NULL,agent_id TEXT NOT NULL,candidate_id TEXT NOT NULL,binding_id TEXT NOT NULL,provider_revision_id TEXT NOT NULL,snapshot TEXT NOT NULL,resolution_digest TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,candidate_id,binding_id),UNIQUE(tenant_id,resolution_digest))`
        },
        {
          sql: 'CREATE INDEX plugin_resolutions_candidate ON plugin_resolutions(tenant_id,candidate_id,binding_id)'
        }
      ]
    },
    { version: 2, statements: sqliteWorkflowTableStatements },
    { version: 3, statements: sqliteWorkflowInstallationStatements },
    { version: 4, statements: sqliteAgentTableStatements }
  ]);
  await openSqliteAuthorizationAuditStore(database);
  return new SqlAgentPlatformStore(sqliteEngine(database), sqliteAgentPlatformOptions(database));
}

/** The local host keys personal data by its host owner and fences consumers in every commit. */
export function sqliteAgentPlatformOptions(database: SqliteDatabase) {
  const fence = sqliteCommitFence(database);
  return {
    personalDataOwner: 'ownerId' as const,
    readCommitFence: <T>(guards: readonly EngineStatement[], task: () => Promise<T>) =>
      database.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, () =>
        database.withReadConsumerGuard(() => fence(guards, task))
      )
  };
}
