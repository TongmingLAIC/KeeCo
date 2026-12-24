import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  defineTable,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import type { DocumentContentReference, DocumentContentStore } from './content-core.js';
import {
  documentHandoffState,
  MAX_DOCUMENT_HANDOFF_BYTES,
  type DocumentHandoffSnapshot
} from './handoff.js';
import { existingIdentity, identityAliases } from './identity-aliases.js';
import { legacyDocumentHistory, type LegacyContent } from './legacy-index.js';
import type {
  DocumentAuthorityHandoffPort,
  DocumentIdentityAlias,
  DocumentStore,
  DocumentTransaction
} from './store.js';
import {
  DocumentError,
  documentDigest,
  validActor,
  validDocumentDigest,
  validDocumentRevision,
  validId,
  validProposal,
  validReceipt,
  validateCommitRequest,
  type DocumentActor,
  type DocumentCommitRequest,
  type DocumentCommitResult,
  type DocumentFormat,
  type DocumentProposal,
  type DocumentReceipt,
  type DocumentRevision,
  type DocumentRevisionMetadata,
  type ProposalStatus
} from './types.js';

export const documentRevisionsTable = defineTable({
  name: 'document_revisions',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    document_id: { type: 'text' },
    version: { type: 'integer' },
    content: { type: 'blob', nullable: true },
    content_ref: { type: 'json', nullable: true },
    content_bytes: { type: 'integer', nullable: true },
    content_digest: { type: 'text' },
    format: { type: 'text' },
    source_name: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'document_id', 'version']]
});

export const documentProposalsTable = defineTable({
  name: 'document_proposals',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    document_id: { type: 'text' },
    proposal_id: { type: 'text' },
    base_version: { type: 'integer' },
    proposal_digest: { type: 'text' },
    content: { type: 'blob', nullable: true },
    content_ref: { type: 'json', nullable: true },
    content_bytes: { type: 'integer', nullable: true },
    metadata: { type: 'json' },
    status: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'document_id', 'proposal_id']]
});

export const documentReceiptsTable = defineTable({
  name: 'document_receipts',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    document_id: { type: 'text' },
    request_key: { type: 'text' },
    request_digest: { type: 'text' },
    response: { type: 'json' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'document_id', 'request_key']]
});

export const documentIdentityBindingsTable = defineTable({
  name: 'document_identity_bindings',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    alias_digest: { type: 'text' },
    document_id: { type: 'text' },
    allocated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'alias_digest']]
});

export const documentHandoffStagingTable = defineTable({
  name: 'document_handoff_staging',
  columns: {
    transfer_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    document_id: { type: 'text' },
    digest: { type: 'text' },
    snapshot: { type: 'text' }
  }
});

export interface DocumentWorkingFiles {
  synchronize(
    actor: DocumentActor,
    head: { id: string; digest: string; load: () => Promise<Uint8Array> }
  ): Promise<Uint8Array | undefined>;
}

type Row = Record<string, EngineValue>;
type Statement = { sql: string; params: EngineValue[]; expectRows?: number };

const SCOPE = 'tenant_id=? AND owner_user_id=? AND document_id=?';
const REVISION =
  'SELECT version,content,CAST(content_ref AS TEXT) AS content_ref,content_digest,format,source_name FROM document_revisions';
const PROPOSAL =
  'SELECT proposal_id,base_version,proposal_digest,content,CAST(content_ref AS TEXT) AS content_ref,CAST(metadata AS TEXT) AS metadata,status FROM document_proposals';
const METADATA =
  'SELECT r.document_id,r.version,r.content_digest,r.format,r.source_name,r.created_at,r.content_bytes,CAST(r.content_ref AS TEXT) AS content_ref,length(r.content) AS inline_bytes FROM document_revisions r';
const HEAD = `r.version=(SELECT MAX(m.version) FROM document_revisions m
  WHERE m.tenant_id=r.tenant_id AND m.owner_user_id=r.owner_user_id AND m.document_id=r.document_id)`;

/**
 * Every writer of one document's rows holds this key. On PostgreSQL it also
 * takes the advisory lock earlier releases took for the same document.
 */
const documentLock = (actor: DocumentActor, id: string) =>
  `document/${actor.tenantId} ${actor.userId} ${id}`;

const conflict = () => new DocumentError('document_version_conflict', 'document: version conflict');
const invalidRequest = () => new DocumentError('document_invalid', 'document: invalid request');
const notFound = () => new DocumentError('document_not_found', 'document: not found');

const reference = (value: EngineValue | undefined): DocumentContentReference | null =>
  value === null || value === undefined
    ? null
    : (JSON.parse(String(value)) as DocumentContentReference);

/** The stored byte length, whichever way the bytes are kept. */
function contentLength(row: Row): number {
  if (row['content_bytes'] !== null && row['content_bytes'] !== undefined)
    return Number(row['content_bytes']);
  return reference(row['content_ref'])?.bytes ?? Number(row['inline_bytes']);
}

function recordedAt(value: EngineValue | undefined): Date {
  return new Date(String(value));
}

/** PostgreSQL compared proposal metadata as jsonb, where object key order is not significant. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`
      )
      .join(',')}}`;
  return JSON.stringify(value);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** The callback reply is stored as JSON, so it must survive JSON before anything is written. */
function jsonReply(reply: unknown): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(reply);
  } catch {
    throw invalidRequest();
  }
  if (serialized === undefined) throw invalidRequest();
  return JSON.parse(serialized);
}

const cloneRevision = (revision: DocumentRevision): DocumentRevision => ({
  ...revision,
  content: new Uint8Array(revision.content)
});

const cloneProposal = (proposal: DocumentProposal): DocumentProposal => ({
  ...proposal,
  content: new Uint8Array(proposal.content),
  metadata: structuredClone(proposal.metadata)
});

const zeroRevision = (id: string): DocumentRevision => ({
  id,
  version: 0,
  content: new Uint8Array(),
  digest: '',
  format: '',
  sourceName: ''
});

const sortProposals = (left: DocumentProposal, right: DocumentProposal) => {
  const pending = (left.status === 'pending' ? 0 : 1) - (right.status === 'pending' ? 0 : 1);
  if (pending !== 0) return pending;
  if (left.baseVersion !== right.baseVersion) return right.baseVersion - left.baseVersion;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
};

/** Reads one document's committed rows. */
interface DocumentReader {
  revision(actor: DocumentActor, id: string, version: number): Promise<DocumentRevision>;
  proposal(actor: DocumentActor, id: string, proposalId: string): Promise<DocumentProposal>;
  proposals(actor: DocumentActor, id: string): Promise<DocumentProposal[]>;
}

/** Staged writes, applied together after the callback resolves; reads see them. */
class WriteTransaction implements DocumentTransaction {
  readonly revisions = new Map<number, DocumentRevision>();
  readonly staged = new Map<string, { proposal: DocumentProposal; inserted: boolean }>();

  constructor(
    private readonly reader: DocumentReader,
    private readonly actor: DocumentActor,
    private readonly id: string,
    private head: DocumentRevision
  ) {}

  current() {
    return cloneRevision(this.head);
  }

  async revision(version: number) {
    if (version === 0 && this.head.version) return this.current();
    const staged = this.revisions.get(version);
    return staged ? cloneRevision(staged) : this.reader.revision(this.actor, this.id, version);
  }

  async commit(document: DocumentRevision) {
    const format = document.format === '' ? this.head.format : document.format;
    const sourceName = document.sourceName === '' ? this.head.sourceName : document.sourceName;
    const next = { ...document, format, sourceName };
    if (
      next.id !== this.id ||
      next.version !== this.head.version + 1 ||
      !validDocumentRevision(next) ||
      (this.head.format !== '' && next.format !== this.head.format) ||
      (this.head.sourceName !== '' && next.sourceName !== this.head.sourceName)
    )
      throw conflict();
    const staged = cloneRevision(next);
    this.revisions.set(next.version, staged);
    this.head = cloneRevision(staged);
  }

  async proposal(proposalId: string) {
    const staged = this.staged.get(proposalId);
    return staged
      ? cloneProposal(staged.proposal)
      : this.reader.proposal(this.actor, this.id, proposalId);
  }

  async proposals() {
    const stored = (await this.reader.proposals(this.actor, this.id)).filter(
      (proposal) => !this.staged.has(proposal.id)
    );
    for (const { proposal } of this.staged.values()) stored.push(cloneProposal(proposal));
    return stored.sort(sortProposals).slice(0, 50);
  }

  async saveProposal(proposal: DocumentProposal) {
    if (proposal.status === 'pending') {
      if (!validProposal(proposal)) throw invalidRequest();
      if (proposal.baseVersion > this.head.version || this.staged.has(proposal.id))
        throw conflict();
      const existing = await this.reader
        .proposal(this.actor, this.id, proposal.id)
        .catch((error: unknown) => {
          if (error instanceof DocumentError && error.code === 'document_not_found') return null;
          throw error;
        });
      if (existing) throw conflict();
      this.staged.set(proposal.id, { proposal: cloneProposal(proposal), inserted: true });
      return;
    }
    if (
      proposal.status !== 'committed' &&
      proposal.status !== 'partially_committed' &&
      proposal.status !== 'rejected'
    )
      throw invalidRequest();
    const staged = this.staged.get(proposal.id);
    if (staged) {
      if (staged.proposal.status !== 'pending') throw conflict();
      this.staged.set(proposal.id, {
        proposal: { ...cloneProposal(staged.proposal), status: proposal.status },
        inserted: staged.inserted
      });
      return;
    }
    const existing = await this.reader
      .proposal(this.actor, this.id, proposal.id)
      .catch((error: unknown) => {
        if (error instanceof DocumentError && error.code === 'document_not_found') return null;
        throw error;
      });
    if (!existing || existing.status !== 'pending') throw conflict();
    this.staged.set(proposal.id, {
      proposal: { ...existing, status: proposal.status },
      inserted: false
    });
  }
}

/** Key-less transact: reads only, and every mutation is refused. */
class ObserveTransaction implements DocumentTransaction {
  constructor(
    private readonly reader: DocumentReader,
    private readonly actor: DocumentActor,
    private readonly id: string,
    private readonly head: DocumentRevision
  ) {}
  current() {
    return cloneRevision(this.head);
  }
  revision(version: number) {
    if (version === 0 && this.head.version) return Promise.resolve(this.current());
    return this.reader.revision(this.actor, this.id, version);
  }
  commit(): Promise<void> {
    return Promise.reject(invalidRequest());
  }
  proposal(proposalId: string) {
    return this.reader.proposal(this.actor, this.id, proposalId);
  }
  saveProposal(): Promise<void> {
    return Promise.reject(invalidRequest());
  }
  proposals() {
    return this.reader.proposals(this.actor, this.id);
  }
}

/**
 * Versioned document history over the shared storage engine. Each document's
 * writers serialize on its lock; a revision, its proposal changes and the
 * idempotency receipt commit together or not at all. Content bytes live in
 * the content store; rows keep verified references.
 */
export class SqlDocumentStore implements DocumentStore {
  private authorityAccess:
    ((actor: DocumentActor, id: string, write: boolean) => Promise<void>) | undefined;
  private workingFiles: DocumentWorkingFiles | undefined;
  private readonly reader: DocumentReader = {
    revision: (actor, id, version) => this.readRevision(actor, id, version),
    proposal: (actor, id, proposalId) => this.readProposalRow(actor, id, proposalId),
    proposals: (actor, id) => this.listProposalRows(actor, id)
  };

  constructor(
    protected readonly engine: StorageEngine,
    protected readonly contentStore?: DocumentContentStore
  ) {}

  /** Desktop working copies: read before a current read or write, and refreshed after a write. */
  bindWorkingFiles(files: DocumentWorkingFiles) {
    if (this.workingFiles) throw new Error('document_working_files_already_bound');
    this.workingFiles = files;
  }

  readonly authorityHandoff: DocumentAuthorityHandoffPort = {
    bindAccess: (check) => {
      if (this.authorityAccess) throw new Error('document_authority_already_bound');
      this.authorityAccess = check;
    },
    coordinate: (actor, id, work) => this.engine.coordinate(documentLock(actor, id), work),
    snapshot: (actor, id) =>
      this.engine.coordinate(documentLock(actor, id), async () => {
        await this.access(actor, id, false);
        return this.snapshot(actor, id);
      }),
    assertVacant: (actor, id) => this.assertVacant(actor, id),
    stage: async (actor, id, transferId, snapshot) => {
      documentHandoffState(actor, id, snapshot);
      const bytes = new TextEncoder().encode(snapshot);
      const digest = documentDigest(bytes);
      const ref = await this.content().put(actor, id, bytes);
      const { rows } = await this.engine.query(
        `INSERT INTO document_handoff_staging(transfer_id,tenant_id,owner_user_id,document_id,digest,snapshot)
        VALUES(?,?,?,?,?,?) ON CONFLICT(transfer_id) DO UPDATE SET transfer_id=excluded.transfer_id
        WHERE document_handoff_staging.tenant_id=excluded.tenant_id AND document_handoff_staging.owner_user_id=excluded.owner_user_id
        AND document_handoff_staging.document_id=excluded.document_id AND document_handoff_staging.digest=excluded.digest RETURNING transfer_id`,
        [transferId, actor.tenantId, actor.userId, id, digest, JSON.stringify(ref)]
      );
      if (rows.length !== 1) throw this.identityConflict();
      return digest;
    },
    activation: (actor, id, transferId, digest) => this.activation(actor, id, transferId, digest),
    discard: async (actor, transferId) => {
      await this.engine.query(
        'DELETE FROM document_handoff_staging WHERE transfer_id=? AND tenant_id=? AND owner_user_id=?',
        [transferId, actor.tenantId, actor.userId]
      );
    }
  };

  async checkReady(): Promise<void> {
    await this.engine.query(
      'SELECT tenant_id,owner_user_id,document_id,version,content,content_ref,content_bytes,content_digest,format,source_name,created_at FROM document_revisions WHERE 1=0'
    );
    await this.engine.query(
      'SELECT tenant_id,owner_user_id,document_id,proposal_id,base_version,proposal_digest,content,content_ref,content_bytes,metadata,status FROM document_proposals WHERE 1=0'
    );
    await this.engine.query(
      'SELECT tenant_id,owner_user_id,document_id,request_key,request_digest,response FROM document_receipts WHERE 1=0'
    );
    await this.engine.query(
      'SELECT tenant_id,owner_user_id,alias_digest,document_id FROM document_identity_bindings WHERE 1=0'
    );
  }

  async resolveIdentity(
    actor: DocumentActor,
    aliasDigest: string,
    legacyDocumentId: string,
    aliases: readonly DocumentIdentityAlias[] = []
  ): Promise<string> {
    if (!validActor(actor) || !validDocumentDigest(aliasDigest) || !validId(legacyDocumentId))
      throw new DocumentError('document_invalid', 'document: invalid identity binding');
    actor = { ...actor };
    const entries = identityAliases({ aliasDigest, legacyDocumentId }, aliases);
    const marks = (count: number) => Array.from({ length: count }, () => '?').join(',');
    return this.engine.transact(async (tx) => {
      // Sorted aliases, so two resolutions never wait for each other.
      for (const entry of entries)
        await tx.lock(documentLock(actor, `document-identity:${entry.aliasDigest}`));
      const bound = await tx.query(
        `SELECT document_id FROM document_identity_bindings WHERE tenant_id=? AND owner_user_id=? AND alias_digest IN (${marks(entries.length)})`,
        [actor.tenantId, actor.userId, ...entries.map((entry) => entry.aliasDigest)]
      );
      const historical = await tx.query(
        `SELECT DISTINCT document_id FROM document_revisions WHERE tenant_id=? AND owner_user_id=? AND document_id IN (${marks(entries.length)})`,
        [actor.tenantId, actor.userId, ...entries.map((entry) => entry.legacyDocumentId)]
      );
      const id =
        existingIdentity(
          [...bound.rows, ...historical.rows].map((row) => String(row['document_id']))
        ) ?? newEntityId();
      const allocatedAt = await tx.now();
      for (const entry of entries)
        await tx.query(
          'INSERT INTO document_identity_bindings(tenant_id,owner_user_id,alias_digest,document_id,allocated_at) VALUES(?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,alias_digest) DO NOTHING',
          [actor.tenantId, actor.userId, entry.aliasDigest, id, allocatedAt]
        );
      return id;
    });
  }

  async transact(
    actor: DocumentActor,
    documentId: string,
    key: string,
    digest: string,
    fn: (tx: DocumentTransaction) => Promise<unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!validActor(actor) || !validId(documentId)) throw invalidRequest();
    if (key === '')
      return this.within(actor, documentId, false, true, async (current) => {
        const tx = new ObserveTransaction(
          this.reader,
          actor,
          documentId,
          current ?? (await this.latest(actor, documentId)) ?? zeroRevision(documentId)
        );
        signal?.throwIfAborted();
        const reply = await fn(tx);
        signal?.throwIfAborted();
        jsonReply(reply);
        return reply;
      });
    return this.within(actor, documentId, true, true, async (current) => {
      const prior = await this.receiptRow(actor, documentId, key);
      if (prior) {
        if (prior.digest !== digest)
          throw new DocumentError(
            'document_idempotency_conflict',
            'document: idempotency key reused with different input'
          );
        return prior.response;
      }
      const tx = new WriteTransaction(
        this.reader,
        actor,
        documentId,
        current ?? (await this.latest(actor, documentId)) ?? zeroRevision(documentId)
      );
      signal?.throwIfAborted();
      const reply = jsonReply(await fn(tx));
      signal?.throwIfAborted();
      await this.apply(actor, documentId, tx, { key, digest, response: reply }, signal);
      return structuredClone(reply);
    });
  }

  async readDocument(
    actor: DocumentActor,
    documentId: string,
    version: number
  ): Promise<DocumentRevision> {
    if (!validActor(actor) || !validId(documentId) || version < 0) throw invalidRequest();
    return this.within(
      actor,
      documentId,
      false,
      version === 0,
      async (current) => current ?? this.readRevision(actor, documentId, version)
    );
  }

  async readProposal(
    actor: DocumentActor,
    documentId: string,
    proposalId: string
  ): Promise<DocumentProposal> {
    if (!validActor(actor) || !validId(documentId) || !validId(proposalId)) throw invalidRequest();
    await this.access(actor, documentId, false);
    return this.readProposalRow(actor, documentId, proposalId);
  }

  async listProposals(actor: DocumentActor, documentId: string): Promise<DocumentProposal[]> {
    if (!validActor(actor) || !validId(documentId)) throw invalidRequest();
    await this.access(actor, documentId, false);
    return this.listProposalRows(actor, documentId);
  }

  async readReceipt(
    actor: DocumentActor,
    documentId: string,
    key: string
  ): Promise<DocumentReceipt> {
    if (!validActor(actor) || !validId(documentId) || !validId(key)) throw invalidRequest();
    await this.access(actor, documentId, false);
    const receipt = await this.receiptRow(actor, documentId, key);
    if (!receipt) throw notFound();
    if (!validReceipt(receipt)) throw invalidRequest();
    return receipt;
  }

  async readRevisionMetadata(
    actor: DocumentActor,
    documentId: string,
    version: number
  ): Promise<DocumentRevisionMetadata> {
    if (!validActor(actor) || !validId(documentId) || !Number.isSafeInteger(version) || version < 1)
      throw invalidRequest();
    await this.access(actor, documentId, false);
    const row = (
      await this.engine.query(`${METADATA} WHERE ${SCOPE} AND version=?`, [
        actor.tenantId,
        actor.userId,
        documentId,
        version
      ])
    ).rows[0];
    if (!row) throw notFound();
    return this.metadata(actor, documentId, row, version);
  }

  async readRevisionMetadataMany(
    actor: DocumentActor,
    references: readonly { documentId: string; version: number }[]
  ): Promise<DocumentRevisionMetadata[]> {
    if (
      !validActor(actor) ||
      references.some(
        (entry) =>
          !validId(entry.documentId) || !Number.isSafeInteger(entry.version) || entry.version < 1
      )
    )
      throw invalidRequest();
    for (const id of new Set(references.map((entry) => entry.documentId)))
      await this.access(actor, id, false);
    const pairs = [
      ...new Map(
        references.map((entry) => [JSON.stringify([entry.documentId, entry.version]), entry])
      )
    ];
    const found = new Map<string, Row>();
    for (let offset = 0; offset < pairs.length; offset += 256) {
      const batch = pairs.slice(offset, offset + 256);
      const { rows } = await this.engine.query(
        `${METADATA} WHERE tenant_id=? AND owner_user_id=? AND (${batch.map(() => '(document_id=? AND version=?)').join(' OR ')})`,
        [
          actor.tenantId,
          actor.userId,
          ...batch.flatMap(([, entry]) => [entry.documentId, entry.version])
        ]
      );
      for (const row of rows)
        found.set(JSON.stringify([String(row['document_id']), Number(row['version'])]), row);
    }
    return references.map((entry) => {
      const row = found.get(JSON.stringify([entry.documentId, entry.version]));
      if (!row) throw notFound();
      return this.metadata(actor, entry.documentId, row, entry.version);
    });
  }

  async readCurrentMetadataMany(
    actor: DocumentActor,
    documentIds: readonly string[]
  ): Promise<DocumentRevisionMetadata[]> {
    if (!validActor(actor) || documentIds.some((id) => !validId(id))) throw invalidRequest();
    const unique = [...new Set(documentIds)];
    for (const id of unique) await this.within(actor, id, false, true, async () => undefined);
    const found = new Map<string, Row>();
    for (let offset = 0; offset < unique.length; offset += 256) {
      const batch = unique.slice(offset, offset + 256);
      const { rows } = await this.engine.query(
        `${METADATA} WHERE tenant_id=? AND owner_user_id=? AND document_id IN (${batch.map(() => '?').join(',')}) AND ${HEAD}`,
        [actor.tenantId, actor.userId, ...batch]
      );
      for (const row of rows) found.set(String(row['document_id']), row);
    }
    return documentIds.map((id) => {
      const row = found.get(id);
      if (!row) throw notFound();
      return this.metadata(actor, id, row, Number(row['version']));
    });
  }

  async commitBatch(
    actor: DocumentActor,
    documentId: string,
    request: DocumentCommitRequest
  ): Promise<DocumentCommitResult> {
    if (!validActor(actor)) throw invalidRequest();
    validateCommitRequest(documentId, request);
    return this.within(actor, documentId, true, true, (current) =>
      this.commitLocked(actor, documentId, request, current)
    );
  }

  /** Copies legacy inline bytes into the content store and replaces them with references. Safe to resume. */
  async migrateInlineContent(actor: DocumentActor, documentId: string): Promise<void> {
    if (!validActor(actor) || !validId(documentId)) throw invalidRequest();
    await this.engine.coordinate(documentLock(actor, documentId), async () => {
      await this.access(actor, documentId, true);
      const statements = await this.externalized(actor, documentId);
      if (statements.length) await this.engine.transaction(statements);
    });
  }

  /** A new document's rows, for a caller's atomic batch that creates it with other records. */
  async prepareCreate(
    actor: DocumentActor,
    document: DocumentRevision
  ): Promise<EngineStatement[]> {
    if (!validActor(actor)) throw invalidRequest();
    const revision = { ...document, version: 1 };
    const receipt = {
      key: 'file-create',
      digest: document.digest,
      response: { documentId: document.id }
    };
    validateCommitRequest(document.id, { expectedVersion: 0, revision, proposals: [], receipt });
    const at = await this.engine.now();
    return [
      await this.revisionInsert(actor, revision, at, false),
      this.receiptInsert(actor, document.id, receipt, at, false)
    ];
  }

  private access(actor: DocumentActor, id: string, write: boolean): Promise<void> {
    return this.authorityAccess?.(actor, id, write) ?? Promise.resolve();
  }

  private content(): DocumentContentStore {
    if (!this.contentStore)
      throw new DocumentError('document_invalid', 'document: file storage is not configured');
    return this.contentStore;
  }

  private identityConflict() {
    return new DocumentError(
      'document_identity_conflict',
      'document: target already owns this identity'
    );
  }

  /**
   * Runs `work` after the authority check. Writers hold the document lock, and
   * so does a current read while working files are bound, because reading one
   * may commit the working copy's changes first.
   */
  private within<T>(
    actor: DocumentActor,
    id: string,
    write: boolean,
    current: boolean,
    work: (current?: DocumentRevision) => Promise<T>
  ): Promise<T> {
    const files = current ? this.workingFiles : undefined;
    const body = async () => {
      await this.access(actor, id, write);
      const original = files ? await this.adoptWorkingFile(files, actor, id) : undefined;
      return work(original);
    };
    return write || files ? this.engine.coordinate(documentLock(actor, id), body) : body();
  }

  private async adoptWorkingFile(files: DocumentWorkingFiles, actor: DocumentActor, id: string) {
    const row = await this.revisionRow(actor, id, 0);
    if (!row) return;
    const head = this.revisionInfo(id, row);
    let stored: Uint8Array | undefined;
    const load = async () => {
      stored ??= await this.bytes(actor, id, row);
      if (!validDocumentRevision({ ...head, content: stored })) throw invalidRequest();
      return stored;
    };
    const content =
      (await files.synchronize(actor, { id, digest: head.digest, load })) ?? (await load());
    const digest = documentDigest(content);
    if (digest === head.digest) {
      const original = { ...head, content };
      if (!validDocumentRevision(original)) throw invalidRequest();
      return original;
    }
    await this.access(actor, id, true);
    const revision = { ...head, content, digest, version: head.version + 1 };
    if (!validDocumentRevision(revision)) throw invalidRequest();
    await this.apply(
      actor,
      id,
      { revisions: new Map([[revision.version, revision]]), staged: new Map() },
      { key: `local-file:${head.version}:${digest}`, digest, response: {} }
    );
    return revision;
  }

  private async commitLocked(
    actor: DocumentActor,
    documentId: string,
    request: DocumentCommitRequest,
    current?: DocumentRevision
  ): Promise<DocumentCommitResult> {
    const prior = await this.receiptRow(actor, documentId, request.receipt.key);
    if (prior) {
      if (prior.digest !== request.receipt.digest)
        throw new DocumentError(
          'document_idempotency_conflict',
          'document: idempotency key reused with different input'
        );
      return { receipt: prior, replayed: true };
    }
    const tx = new WriteTransaction(
      this.reader,
      actor,
      documentId,
      current ?? (await this.latest(actor, documentId)) ?? zeroRevision(documentId)
    );
    if (tx.current().version !== request.expectedVersion) throw conflict();
    if (request.revision !== null) await tx.commit(request.revision);
    for (const proposal of request.proposals) {
      if (proposal.status === 'pending') {
        if (
          request.expectedVersion === 0 ||
          (proposal.baseVersion !== request.expectedVersion &&
            (request.revision === null || proposal.baseVersion !== request.revision.version))
        )
          throw conflict();
        await tx.saveProposal(proposal);
      } else {
        const existing = await tx.proposal(proposal.id).catch((error: unknown) => {
          if (error instanceof DocumentError && error.code === 'document_not_found')
            throw conflict();
          throw error;
        });
        if (
          existing.status !== 'pending' ||
          existing.baseVersion !== proposal.baseVersion ||
          existing.digest !== proposal.digest ||
          !sameBytes(existing.content, proposal.content) ||
          canonicalJson(existing.metadata) !== canonicalJson(proposal.metadata)
        )
          throw conflict();
        await tx.saveProposal(proposal);
      }
    }
    await this.apply(actor, documentId, tx, {
      key: request.receipt.key,
      digest: request.receipt.digest,
      response: jsonReply(request.receipt.response)
    });
    return { receipt: request.receipt, replayed: false };
  }

  /** One batch: the staged revisions and proposals, the receipt, and legacy bytes moved to files. */
  private async apply(
    actor: DocumentActor,
    documentId: string,
    tx: Pick<WriteTransaction, 'revisions' | 'staged'>,
    receipt: DocumentReceipt,
    signal?: AbortSignal
  ): Promise<void> {
    const at = await this.engine.now();
    const statements: EngineStatement[] = [];
    const revisions = [...tx.revisions.values()].sort((a, b) => a.version - b.version);
    for (const revision of revisions)
      statements.push(await this.revisionInsert(actor, revision, at, true));
    for (const { proposal, inserted } of tx.staged.values()) {
      if (inserted) {
        const ref = await this.content().put(actor, documentId, proposal.content);
        statements.push({
          sql: `INSERT INTO document_proposals(tenant_id,owner_user_id,document_id,proposal_id,base_version,proposal_digest,content_ref,content_bytes,metadata,status,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,document_id,proposal_id) DO NOTHING`,
          params: [
            actor.tenantId,
            actor.userId,
            documentId,
            proposal.id,
            proposal.baseVersion,
            proposal.digest,
            JSON.stringify(ref),
            ref.bytes,
            JSON.stringify(proposal.metadata),
            proposal.status,
            at
          ],
          expectRows: 1
        });
      } else
        statements.push({
          sql: `UPDATE document_proposals SET status=? WHERE ${SCOPE} AND proposal_id=? AND status='pending' AND base_version=? AND proposal_digest=?`,
          params: [
            proposal.status,
            actor.tenantId,
            actor.userId,
            documentId,
            proposal.id,
            proposal.baseVersion,
            proposal.digest
          ],
          expectRows: 1
        });
    }
    statements.push(this.receiptInsert(actor, documentId, receipt, at, true));
    statements.push(...(await this.externalized(actor, documentId)));
    signal?.throwIfAborted();
    try {
      await this.engine.transaction(statements);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw conflict();
      throw error;
    }
    const head = revisions.at(-1);
    if (head && this.workingFiles)
      await this.workingFiles.synchronize(actor, {
        id: documentId,
        digest: head.digest,
        load: async () => head.content
      });
  }

  private async revisionInsert(
    actor: DocumentActor,
    revision: DocumentRevision,
    at: string,
    guarded: boolean
  ): Promise<EngineStatement> {
    const ref = await this.content().put(actor, revision.id, revision.content);
    return {
      sql: `INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content_ref,content_bytes,content_digest,format,source_name,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)${guarded ? ' ON CONFLICT(tenant_id,owner_user_id,document_id,version) DO NOTHING' : ''}`,
      params: [
        actor.tenantId,
        actor.userId,
        revision.id,
        revision.version,
        JSON.stringify(ref),
        ref.bytes,
        revision.digest,
        revision.format,
        revision.sourceName,
        at
      ],
      ...(guarded ? { expectRows: 1 } : {})
    };
  }

  private receiptInsert(
    actor: DocumentActor,
    documentId: string,
    receipt: DocumentReceipt,
    at: string,
    guarded: boolean
  ): EngineStatement {
    return {
      sql: `INSERT INTO document_receipts(tenant_id,owner_user_id,document_id,request_key,request_digest,response,created_at)
        VALUES(?,?,?,?,?,?,?)${guarded ? ' ON CONFLICT(tenant_id,owner_user_id,document_id,request_key) DO NOTHING' : ''}`,
      params: [
        actor.tenantId,
        actor.userId,
        documentId,
        receipt.key,
        receipt.digest,
        JSON.stringify(receipt.response),
        at
      ],
      ...(guarded ? { expectRows: 1 } : {})
    };
  }

  /** Statements that replace this document's legacy inline bytes with verified file references. */
  private async externalized(actor: DocumentActor, id: string): Promise<EngineStatement[]> {
    const statements: EngineStatement[] = [];
    for (const [table, identity] of [
      ['document_revisions', 'version'],
      ['document_proposals', 'proposal_id']
    ] as const) {
      const scope = [actor.tenantId, actor.userId, id];
      const { rows } = await this.engine.query(
        `SELECT ${identity} FROM ${table} WHERE ${SCOPE} AND content IS NOT NULL`,
        scope
      );
      for (const row of rows) {
        const selected = (
          await this.engine.query(
            `SELECT content FROM ${table} WHERE ${SCOPE} AND ${identity}=? AND content IS NOT NULL`,
            [...scope, row[identity]!]
          )
        ).rows[0];
        if (!selected) continue;
        const ref = await this.content().put(actor, id, selected['content'] as Uint8Array);
        statements.push({
          sql: `UPDATE ${table} SET content=NULL,content_ref=?,content_bytes=? WHERE ${SCOPE} AND ${identity}=? AND content IS NOT NULL`,
          params: [JSON.stringify(ref), ref.bytes, ...scope, row[identity]!]
        });
      }
    }
    return statements;
  }

  private async bytes(actor: DocumentActor, id: string, row: Row): Promise<Uint8Array> {
    const ref = reference(row['content_ref']);
    if (ref) return this.content().get(actor, id, ref);
    const inline = row['content'];
    if (!(inline instanceof Uint8Array)) throw invalidRequest();
    return inline;
  }

  private async revisionRow(actor: DocumentActor, documentId: string, version: number) {
    const { rows } = await this.engine.query(
      version === 0
        ? `${REVISION} WHERE ${SCOPE} ORDER BY version DESC LIMIT 1`
        : `${REVISION} WHERE ${SCOPE} AND version=?`,
      [actor.tenantId, actor.userId, documentId, ...(version === 0 ? [] : [version])]
    );
    return rows[0];
  }

  private revisionInfo(documentId: string, row: Row) {
    return {
      id: documentId,
      version: Number(row['version']),
      digest: String(row['content_digest']),
      format: String(row['format']) as DocumentFormat,
      sourceName: String(row['source_name'])
    };
  }

  private async readRevision(
    actor: DocumentActor,
    documentId: string,
    version: number
  ): Promise<DocumentRevision> {
    const row = await this.revisionRow(actor, documentId, version);
    if (!row) throw notFound();
    const document = {
      ...this.revisionInfo(documentId, row),
      content: await this.bytes(actor, documentId, row)
    };
    if (!validDocumentRevision(document)) throw invalidRequest();
    return document;
  }

  private async latest(actor: DocumentActor, id: string): Promise<DocumentRevision | null> {
    return this.readRevision(actor, id, 0).catch((error: unknown) => {
      if (error instanceof DocumentError && error.code === 'document_not_found') return null;
      throw error;
    });
  }

  private async proposalFrom(
    actor: DocumentActor,
    id: string,
    row: Row
  ): Promise<DocumentProposal> {
    return {
      id: String(row['proposal_id']),
      baseVersion: Number(row['base_version']),
      digest: String(row['proposal_digest']),
      content: await this.bytes(actor, id, row),
      metadata: JSON.parse(String(row['metadata'])) as unknown,
      status: String(row['status']) as ProposalStatus
    };
  }

  private async readProposalRow(
    actor: DocumentActor,
    documentId: string,
    proposalId: string
  ): Promise<DocumentProposal> {
    const row = (
      await this.engine.query(`${PROPOSAL} WHERE ${SCOPE} AND proposal_id=?`, [
        actor.tenantId,
        actor.userId,
        documentId,
        proposalId
      ])
    ).rows[0];
    if (!row) throw notFound();
    return this.proposalFrom(actor, documentId, row);
  }

  private async listProposalRows(actor: DocumentActor, documentId: string) {
    const { rows } = await this.engine.query(
      `${PROPOSAL} WHERE ${SCOPE}
       ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, base_version DESC, proposal_id LIMIT 50`,
      [actor.tenantId, actor.userId, documentId]
    );
    return Promise.all(rows.map((row) => this.proposalFrom(actor, documentId, row)));
  }

  private async receiptRow(
    actor: DocumentActor,
    documentId: string,
    key: string
  ): Promise<DocumentReceipt | null> {
    const row = (
      await this.engine.query(
        `SELECT request_digest,CAST(response AS TEXT) AS response FROM document_receipts WHERE ${SCOPE} AND request_key=?`,
        [actor.tenantId, actor.userId, documentId, key]
      )
    ).rows[0];
    return row
      ? {
          key,
          digest: String(row['request_digest']),
          response: JSON.parse(String(row['response'])) as unknown
        }
      : null;
  }

  private metadata(
    actor: DocumentActor,
    documentId: string,
    row: Row,
    version: number
  ): DocumentRevisionMetadata {
    const at = recordedAt(row['created_at']);
    const length = contentLength(row);
    if (
      Number(row['version']) !== version ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      !validDocumentDigest(String(row['content_digest'])) ||
      Number.isNaN(at.getTime()) ||
      !Number.isSafeInteger(length) ||
      length < 0
    )
      throw invalidRequest();
    return {
      actor: { ...actor },
      documentId,
      version,
      digest: String(row['content_digest']),
      recordedAt: at,
      contentLength: length,
      format: String(row['format']) as DocumentFormat,
      sourceName: String(row['source_name'])
    };
  }

  private async assertVacant(actor: DocumentActor, id: string): Promise<void> {
    const { rows } = await this.engine.query(
      `SELECT version FROM document_revisions WHERE ${SCOPE} LIMIT 1`,
      [actor.tenantId, actor.userId, id]
    );
    if (rows.length) throw this.identityConflict();
  }

  /** The history snapshot, admitted against the transfer limit before any bytes are read. */
  private async snapshot(actor: DocumentActor, id: string): Promise<string> {
    const scope = [actor.tenantId, actor.userId, id];
    const tooLarge = () =>
      new DocumentError('document_invalid', 'document: handoff snapshot exceeds material limit');
    // Text length bounds the stored JSON from below; the exact size is checked once the rows are read.
    const sized = async (table: string, bytes: string, limit: number) => {
      const row = (
        await this.engine.query(
          `SELECT COUNT(*) AS n, SUM(${bytes}) AS bytes FROM ${table} WHERE ${SCOPE}`,
          scope
        )
      ).rows[0]!;
      if (Number(row['n']) > limit)
        throw new DocumentError('document_invalid', 'document: invalid handoff snapshot');
      return Number(row['bytes'] ?? 0);
    };
    const content = '4*((COALESCE(content_bytes,length(content))+2)/3)+512';
    const budget =
      (await sized('document_revisions', content, 256)) +
      (await sized('document_proposals', `${content}+length(CAST(metadata AS TEXT))`, 128)) +
      (await sized('document_receipts', 'length(CAST(response AS TEXT))+512', 256));
    if (budget > MAX_DOCUMENT_HANDOFF_BYTES) throw tooLarge();
    const revisions = (
      await this.engine.query(
        `SELECT version,content,CAST(content_ref AS TEXT) AS content_ref,content_bytes,length(content) AS inline_bytes,content_digest,format,source_name,created_at FROM document_revisions WHERE ${SCOPE} ORDER BY version LIMIT 257`,
        scope
      )
    ).rows;
    const proposals = (
      await this.engine.query(
        `SELECT proposal_id,content_bytes,CAST(content_ref AS TEXT) AS content_ref,length(content) AS inline_bytes,CAST(metadata AS TEXT) AS metadata FROM document_proposals WHERE ${SCOPE} ORDER BY proposal_id LIMIT 129`,
        scope
      )
    ).rows;
    const receipts = (
      await this.engine.query(
        `SELECT request_key,request_digest,CAST(response AS TEXT) AS response FROM document_receipts WHERE ${SCOPE} ORDER BY request_key LIMIT 257`,
        scope
      )
    ).rows;
    let exact = 0;
    for (const row of revisions) exact += 4 * Math.ceil(contentLength(row) / 3) + 512;
    for (const row of proposals)
      exact +=
        4 * Math.ceil(contentLength(row) / 3) + 512 + utf8ByteLength(String(row['metadata']));
    for (const row of receipts) exact += utf8ByteLength(String(row['response'])) + 512;
    if (exact > MAX_DOCUMENT_HANDOFF_BYTES) throw tooLarge();
    const snapshot: DocumentHandoffSnapshot = {
      version: 1,
      documentId: id,
      revisions: [],
      proposals: [],
      receipts: receipts.map((row) => ({
        key: String(row['request_key']),
        digest: String(row['request_digest']),
        response: JSON.parse(String(row['response'])) as unknown
      }))
    };
    for (const row of revisions)
      snapshot.revisions.push({
        version: Number(row['version']),
        content: encodeBase64Text(await this.bytes(actor, id, row)),
        digest: String(row['content_digest']),
        format: String(row['format']) as DocumentFormat,
        sourceName: String(row['source_name']),
        recordedAt: recordedAt(row['created_at']).toISOString()
      });
    for (const row of proposals) {
      const proposal = await this.readProposalRow(actor, id, String(row['proposal_id']));
      snapshot.proposals.push({ ...proposal, content: encodeBase64Text(proposal.content) });
    }
    const serialized = JSON.stringify(snapshot);
    documentHandoffState(actor, id, serialized);
    return serialized;
  }

  private async activation(
    actor: DocumentActor,
    id: string,
    transferId: string,
    digest: string
  ): Promise<Statement[]> {
    const row = (
      await this.engine.query(
        'SELECT snapshot FROM document_handoff_staging WHERE transfer_id=? AND tenant_id=? AND owner_user_id=? AND document_id=? AND digest=?',
        [transferId, actor.tenantId, actor.userId, id, digest]
      )
    ).rows[0];
    if (!row)
      throw new DocumentError('document_not_found', 'document: handoff staging unavailable');
    const stored = String(row['snapshot']);
    const parsed = JSON.parse(stored) as { storage?: unknown };
    const history =
      parsed.storage === 'document-index-v2'
        ? legacyDocumentHistory(stored, actor, id)
        : await this.stagedHistory(actor, id, digest, stored, parsed);
    await this.assertVacant(actor, id);
    const prefix = [actor.tenantId, actor.userId, id];
    const at = await this.engine.now();
    const located = async (content: LegacyContent) => {
      if (!content.ref) return this.content().put(actor, id, content.bytes!);
      await this.content().get(actor, id, content.ref);
      return content.ref;
    };
    const statements: Statement[] = [];
    for (const r of history.revisions) {
      const ref = await located(r.content);
      statements.push({
        sql: 'INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content_ref,content_bytes,content_digest,format,source_name,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        params: [
          ...prefix,
          r.version,
          JSON.stringify(ref),
          ref.bytes,
          r.digest,
          r.format,
          r.sourceName,
          r.recordedAt ?? at
        ],
        expectRows: 1
      });
    }
    for (const p of history.proposals) {
      const ref = await located(p.content);
      statements.push({
        sql: 'INSERT INTO document_proposals(tenant_id,owner_user_id,document_id,proposal_id,base_version,proposal_digest,content_ref,content_bytes,metadata,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        params: [
          ...prefix,
          p.id,
          p.baseVersion,
          p.digest,
          JSON.stringify(ref),
          ref.bytes,
          JSON.stringify(p.metadata),
          p.status,
          at
        ],
        expectRows: 1
      });
    }
    for (const r of history.receipts)
      statements.push({
        sql: 'INSERT INTO document_receipts(tenant_id,owner_user_id,document_id,request_key,request_digest,response,created_at) VALUES(?,?,?,?,?,?,?)',
        params: [...prefix, r.key, r.digest, JSON.stringify(r.response), at],
        expectRows: 1
      });
    statements.push({
      sql: 'DELETE FROM document_handoff_staging WHERE transfer_id=?',
      params: [transferId],
      expectRows: 1
    });
    return statements;
  }

  /** A staged snapshot, verified against the digest the transfer recorded. */
  private async stagedHistory(
    actor: DocumentActor,
    id: string,
    digest: string,
    stored: string,
    parsed: { storage?: unknown }
  ) {
    const snapshot =
      parsed.storage === 'document-object-v1'
        ? new TextDecoder().decode(
            await this.content().get(actor, id, parsed as DocumentContentReference)
          )
        : stored;
    if (documentDigest(new TextEncoder().encode(snapshot)) !== digest)
      throw this.identityConflict();
    documentHandoffState(actor, id, snapshot);
    const data = JSON.parse(snapshot) as DocumentHandoffSnapshot;
    const inline = (content: string): LegacyContent => ({
      ref: null,
      bytes: decodeBase64Text(content)
    });
    return {
      revisions: data.revisions.map((r) => ({
        version: r.version,
        content: inline(r.content),
        digest: r.digest,
        format: r.format,
        sourceName: r.sourceName,
        recordedAt: new Date(r.recordedAt).toISOString()
      })),
      proposals: data.proposals.map((p) => ({ ...p, content: inline(p.content) })),
      receipts: data.receipts
    };
  }
}
