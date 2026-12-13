import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import { isBindingIntact, type ExecutionBinding } from '../execution/binding.js';
import type {
  ExecutionPublication,
  ExecutionPublicationStore,
  PublicationStatus
} from '../execution/publication.js';

type PublicationRow = Record<string, EngineValue>;

const toPublication = (row: PublicationRow): ExecutionPublication => {
  const id = String(row['publication_id']);
  const binding = JSON.parse(String(row['binding'])) as ExecutionBinding;
  if (!binding || !isBindingIntact(binding))
    throw new Error(`execution publication ${id}: stored binding failed integrity`);
  if (binding.closureDigest !== row['closure_digest'])
    throw new Error(`execution publication ${id}: closure digest column drift`);
  return {
    publicationId: id,
    tenantId: String(row['tenant_id']),
    agentId: String(row['agent_id']),
    installationId: String(row['installation_id']),
    baseExecutionId: String(row['base_execution_id']),
    parentPublicationId:
      row['parent_publication_id'] === null ? null : String(row['parent_publication_id']),
    generation: Number(row['generation']),
    binding,
    closureDigest: String(row['closure_digest']),
    status: row['status'] as PublicationStatus,
    approval:
      row['approval'] === null
        ? null
        : (JSON.parse(String(row['approval'])) as ExecutionPublication['approval']),
    createdBy: String(row['created_by']),
    createdAt: new Date(String(row['created_at'])).toISOString()
  };
};

const SELECT_COLUMNS = `
  SELECT publication_id, tenant_id, agent_id, installation_id, base_execution_id,
         parent_publication_id, generation, binding, closure_digest, status,
         approval, created_by, created_at
    FROM execution_publications`;

/** Stored bindings are never rewritten; the only row change is approved → superseded. */
export class SqlExecutionPublicationStore implements ExecutionPublicationStore {
  constructor(private readonly engine: StorageEngine) {}

  async createApproved(publication: ExecutionPublication): Promise<void> {
    // One batch, so a crash never leaves two approved generations of one agent.
    await this.engine.transaction([
      {
        sql: `UPDATE execution_publications
            SET status = 'superseded'
          WHERE tenant_id = ? AND agent_id = ? AND installation_id = ?
            AND status = 'approved' AND publication_id <> ?`,
        params: [
          publication.tenantId,
          publication.agentId,
          publication.installationId,
          publication.publicationId
        ]
      },
      {
        sql: `INSERT INTO execution_publications
           (publication_id, tenant_id, agent_id, installation_id, base_execution_id,
            parent_publication_id, generation, binding, closure_digest, status,
            approval, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [
          publication.publicationId,
          publication.tenantId,
          publication.agentId,
          publication.installationId,
          publication.baseExecutionId,
          publication.parentPublicationId,
          publication.generation,
          JSON.stringify(publication.binding),
          publication.closureDigest,
          publication.status,
          publication.approval ? JSON.stringify(publication.approval) : null,
          publication.createdBy,
          publication.createdAt
        ]
      }
    ]);
  }

  async get(tenantId: string, publicationId: string): Promise<ExecutionPublication | null> {
    const row = (
      await this.engine.query(`${SELECT_COLUMNS} WHERE tenant_id = ? AND publication_id = ?`, [
        tenantId,
        publicationId
      ])
    ).rows[0];
    return row ? toPublication(row) : null;
  }

  async latestApproved(
    tenantId: string,
    agentId: string,
    installationId: string
  ): Promise<ExecutionPublication | null> {
    const row = (
      await this.engine.query(
        `${SELECT_COLUMNS}
          WHERE tenant_id = ? AND agent_id = ? AND installation_id = ? AND status = 'approved'
          ORDER BY generation DESC LIMIT 1`,
        [tenantId, agentId, installationId]
      )
    ).rows[0];
    return row ? toPublication(row) : null;
  }
}
