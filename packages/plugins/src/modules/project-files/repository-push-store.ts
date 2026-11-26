import { type PersonalDataOwner } from '@keeco/identity/portable';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type {
  RepositoryPushRequest,
  RepositoryPushReview,
  RepositoryPushSubmission,
  RepositoryProvider,
  RepositoryPushList,
  RepositoryPushVerification
} from '@keeco/contracts';
import type { RepositorySubmissionDatabase } from '@keeco/repository-hosting';
import { ProjectError } from '../sessions/index.js';

export type RepositoryPushAccess = PersonalDataOwner & {
  connectionId: string;
  /** Revalidates project access and the connection's current operation grant. */
  validate(): Promise<void>;
};
/** Claim before dispatch. A lost result is retained and must never automatically resend. */
export class RepositoryPushStore {
  constructor(
    private readonly db: RepositorySubmissionDatabase,
    private readonly dialect: 'sqlite' | 'postgres'
  ) {}
  private query(sql: string, values: (string | number | null)[]) {
    let index = 0;
    if (this.dialect === 'sqlite') sql = sql.replace(/\baccount_id\b/g, 'owner_id');
    return this.db.query(
      this.dialect === 'postgres' ? sql.replace(/\?/g, () => `$${++index}`) : sql,
      values
    );
  }
  private subject(access: RepositoryPushAccess): string {
    const id = this.dialect === 'sqlite' ? access.ownerId : access.accountId;
    if (!id) throw new ProjectError('project_denied', 'Repository owner does not match this host');
    return id;
  }
  private digest(request: RepositoryPushRequest, identity: string) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          identity,
          request.projectId,
          request.owner,
          request.repo,
          request.branch,
          request.expectedRevision
        ])
      )
      .digest('hex');
  }
  async list(
    access: RepositoryPushAccess,
    provider: RepositoryProvider,
    target: RepositoryPushList
  ) {
    await access.validate();
    const field = (name: string) =>
      this.dialect === 'postgres'
        ? `p.record::jsonb->>'${name}'`
        : `json_extract(p.record,'$.${name}')`;
    const result = await this.query(
      `SELECT p.record,v.record AS verification FROM repository_push_submissions p
      LEFT JOIN repository_push_verifications v ON v.id=(SELECT id FROM repository_push_verifications WHERE submission_id=p.id ORDER BY id DESC LIMIT 1)
      WHERE p.account_id=? AND p.connection_id=?
      AND ${field('provider')}=? AND ${field('repository')}=? AND ${field('projectId')}=?
      ${target.commandKey ? 'AND p.command_key=?' : ''} ORDER BY p.id DESC LIMIT 50`,
      [
        this.subject(access),
        access.connectionId,
        provider,
        `${target.owner}/${target.repo}`,
        target.projectId,
        ...(target.commandKey ? [target.commandKey] : [])
      ]
    );
    await access.validate();
    return result.rows.map((row) => ({
      ...(JSON.parse(String(row.record)) as RepositoryPushSubmission),
      ...(row.verification
        ? { verification: JSON.parse(String(row.verification)) as RepositoryPushVerification }
        : {})
    }));
  }
  async find(
    access: RepositoryPushAccess,
    request: RepositoryPushRequest,
    identity: string
  ): Promise<RepositoryPushSubmission | null> {
    const row = (
      await this.query(
        'SELECT digest,record FROM repository_push_submissions WHERE account_id=? AND connection_id=? AND command_key=?',
        [this.subject(access), access.connectionId, request.commandKey]
      )
    ).rows[0];
    if (!row) return null;
    if (row.digest !== this.digest(request, identity))
      throw new ProjectError('project_conflict', '推送请求内容已变化，请保留原请求查询结果。');
    return JSON.parse(String(row.record)) as RepositoryPushSubmission;
  }
  async claim(
    access: RepositoryPushAccess,
    request: RepositoryPushRequest,
    identity: string,
    review: RepositoryPushReview
  ) {
    const record: RepositoryPushSubmission = {
      id: newEntityId(),
      commandKey: request.commandKey,
      projectId: request.projectId,
      provider: review.provider,
      repository: review.repository,
      externalRepositoryId: review.externalRepositoryId,
      branch: request.branch,
      sourceCommit: review.sourceCommit,
      remoteCommit: review.remoteCommit,
      status: 'pending',
      writeAttempt: 'not-started',
      message: null,
      createdAt: new Date().toISOString()
    };
    const result = await this.query(
      `INSERT INTO repository_push_submissions(id,account_id,connection_id,command_key,digest,record)
      VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,connection_id,command_key) DO NOTHING RETURNING id`,
      [
        record.id,
        this.subject(access),
        access.connectionId,
        request.commandKey,
        this.digest(request, identity),
        JSON.stringify(record)
      ]
    );
    if (result.rows.length) return { claimed: true, record };
    const previous = await this.find(access, request, identity);
    if (!previous) throw new Error('repository_push_claim_missing');
    return { claimed: false, record: previous };
  }
  async save(access: RepositoryPushAccess, record: RepositoryPushSubmission) {
    const result = await this.query(
      'UPDATE repository_push_submissions SET record=? WHERE id=? AND account_id=? AND connection_id=? RETURNING id',
      [
        JSON.stringify({ ...record, verification: undefined }),
        record.id,
        this.subject(access),
        access.connectionId
      ]
    );
    if (result.rows.length !== 1) throw new Error('repository_push_result_not_saved');
  }
  async observe(
    access: RepositoryPushAccess,
    record: RepositoryPushSubmission,
    observedCommit: string
  ) {
    await access.validate();
    const verification: RepositoryPushVerification = {
      id: newEntityId(),
      submissionId: record.id,
      observedCommit,
      matches: observedCommit === record.sourceCommit,
      checkedAt: new Date().toISOString()
    };
    const result = await this.query(
      `INSERT INTO repository_push_verifications(id,submission_id,record)
      SELECT ?,id,? FROM repository_push_submissions WHERE id=? AND account_id=? AND connection_id=? RETURNING id`,
      [
        verification.id,
        JSON.stringify(verification),
        record.id,
        this.subject(access),
        access.connectionId
      ]
    );
    if (result.rows.length !== 1) throw new Error('repository_push_verification_not_saved');
    await access.validate();
    return { ...record, verification };
  }
}
export const repositoryPushSubmissionsTable = `CREATE TABLE repository_push_submissions(
 id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES identity_accounts(id), connection_id TEXT NOT NULL,
 command_key TEXT NOT NULL, digest TEXT NOT NULL, record TEXT NOT NULL, UNIQUE(account_id,connection_id,command_key))`;
export const repositoryPushVerificationsTable = `CREATE TABLE repository_push_verifications(
 id TEXT PRIMARY KEY, submission_id TEXT NOT NULL REFERENCES repository_push_submissions(id), record TEXT NOT NULL)`;
export const repositoryPushVerificationsIndex =
  'CREATE INDEX repository_push_verifications_submission ON repository_push_verifications(submission_id,id)';
