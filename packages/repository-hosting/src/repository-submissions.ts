import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type {
  RepositoryPullCreate,
  RepositoryPullSubmission,
  RepositoryProvider
} from '@keeco/contracts';
import { ConnectorInvokeError, type ConnectorInvokeContext } from '@keeco/connections';

type Authority = NonNullable<ConnectorInvokeContext['authority']>;
type Value = string | number | null;
export interface RepositorySubmissionDatabase {
  query(sql: string, values: Value[]): Promise<{ rows: Record<string, unknown>[] }>;
}
/** One durable admission per account/connection/client command. Pending writes
 * are never replayed: losing a response cannot prove the provider did nothing. */
export class RepositorySubmissions {
  constructor(
    private readonly database: RepositorySubmissionDatabase,
    private readonly dialect: 'sqlite' | 'postgres'
  ) {}
  private query(sql: string, values: Value[]) {
    let index = 0;
    if (this.dialect === 'sqlite') sql = sql.replace(/\baccount_id\b/g, 'owner_id');
    return this.database.query(
      this.dialect === 'postgres' ? sql.replace(/\?/g, () => `$${++index}`) : sql,
      values
    );
  }
  private subject(authority: Authority): string {
    const id = this.dialect === 'sqlite' ? authority.ownerId : authority.accountId;
    if (!id)
      throw new ConnectorInvokeError(
        'repository_identity_invalid',
        'Connection ownership does not match this host'
      );
    return id;
  }
  private digest(provider: RepositoryProvider, request: RepositoryPullCreate) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          provider,
          request.owner,
          request.repo,
          request.head,
          request.base,
          request.headCommit,
          request.baseCommit,
          request.title,
          request.body,
          request.draft
        ])
      )
      .digest('hex');
  }
  async find(
    authority: Authority,
    provider: RepositoryProvider,
    request: RepositoryPullCreate
  ): Promise<RepositoryPullSubmission | null> {
    const row = (
      await this.query(
        'SELECT digest,record FROM repository_pull_submissions WHERE account_id=? AND connection_id=? AND command_key=?',
        [this.subject(authority), authority.connectionId, request.commandKey]
      )
    ).rows[0];
    if (!row) return null;
    if (row.digest !== this.digest(provider, request))
      throw new ConnectorInvokeError(
        'repository_command_changed',
        '这次提交的内容已变化，请保留原请求查询结果。'
      );
    return JSON.parse(String(row.record)) as RepositoryPullSubmission;
  }
  async begin(authority: Authority, provider: RepositoryProvider, request: RepositoryPullCreate) {
    const record: RepositoryPullSubmission = {
      id: newEntityId(),
      provider,
      connectionId: authority.connectionId,
      owner: request.owner,
      repo: request.repo,
      title: request.title,
      head: request.head,
      base: request.base,
      status: 'pending',
      pull: null,
      revisionChanged: false,
      message: null,
      createdAt: new Date().toISOString()
    };
    const result = await this.query(
      `INSERT INTO repository_pull_submissions(id,account_id,connection_id,command_key,digest,record)
      VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,connection_id,command_key) DO NOTHING RETURNING id`,
      [
        record.id,
        this.subject(authority),
        authority.connectionId,
        request.commandKey,
        this.digest(provider, request),
        JSON.stringify(record)
      ]
    );
    if (result.rows.length) return { claimed: true, record };
    const existing = await this.find(authority, provider, request);
    if (!existing) throw new Error('repository_submission_missing');
    return { claimed: false, record: existing };
  }
  async finish(authority: Authority, record: RepositoryPullSubmission) {
    const result = await this.query(
      'UPDATE repository_pull_submissions SET record=? WHERE id=? AND account_id=? AND connection_id=? RETURNING id',
      [JSON.stringify(record), record.id, this.subject(authority), authority.connectionId]
    );
    if (result.rows.length !== 1) throw new Error('repository_submission_not_saved');
  }
  async list(authority: Authority, provider: RepositoryProvider, owner: string, repo: string) {
    const field = (name: string) =>
      this.dialect === 'postgres'
        ? `record::jsonb->>'${name}'`
        : `json_extract(record,'$.${name}')`;
    const result = await this.query(
      `SELECT record FROM repository_pull_submissions WHERE account_id=? AND connection_id=? AND ${field('provider')}=? AND ${field('owner')}=? AND ${field('repo')}=? ORDER BY id DESC LIMIT 20`,
      [this.subject(authority), authority.connectionId, provider, owner, repo]
    );
    return result.rows
      .map((row) => JSON.parse(String(row.record)) as RepositoryPullSubmission)
      .filter((row) => row.provider === provider && row.owner === owner && row.repo === repo)
      .slice(0, 20);
  }
}
export const repositorySubmissionsTable = `CREATE TABLE repository_pull_submissions(
 id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES identity_accounts(id), connection_id TEXT NOT NULL,
 command_key TEXT NOT NULL, digest TEXT NOT NULL, record TEXT NOT NULL, UNIQUE(account_id,connection_id,command_key))`;
