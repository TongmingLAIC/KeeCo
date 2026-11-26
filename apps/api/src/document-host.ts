import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DocumentError,
  documentByteBudget,
  assertDocumentResources,
  DocumentResourceError,
  codeArtifactId,
  documentDigest,
  grantFromWire,
  isZeroInvocationScope,
  validGrant,
  validHostClaims,
  validId,
  validInvocationScope,
  type DocumentActor,
  type DocumentAttachments,
  type DocumentCommitRequest,
  type DocumentFormat,
  type DocumentGrant,
  type DocumentStore,
  type HostClaims,
  type InvocationScope,
  type ProposalStatus
} from '@keeco/document';
import { validCodeArchive, validSvgPreview } from './document-archive.js';

/**
 * Document Host callback surface (P14 batch 2), ported from the legacy Go
 * `document/transport/http` (host.go / invocation.go / host_preview.go),
 * mounted at /host/v1. Out-of-process editing plugins authenticate with the
 * short-lived bearer capability sealed by HostTokenSigner; every route
 * re-narrows the sealed grant/invocation against the durable store.
 *
 * Wire stance: JSON bodies are strictly field-checked like the legacy
 * DisallowUnknownFields decoders; byte fields are standard base64 (Go []byte
 * JSON encoding); the error surface is the legacy {code} envelope — 400
 * invalid_request, 401 unauthorized, 403 forbidden, 404 not_found, 409
 * version_conflict / idempotency_conflict, 503 document_unavailable.
 */

export interface DocumentHostTokenResolver {
  resolveHostToken(token: string): HostClaims;
}

export interface DocumentHostRouteOptions {
  store: DocumentStore;
  attachments: DocumentAttachments;
  tokens: DocumentHostTokenResolver;
  /** Recheck the sealed user's account, membership and tenant on EVERY callback.
   * A signature proves delegation, not continuing membership. Authority failures
   * must throw (503); inactive/mismatched subjects return false (403).
   */
  authorizeActor(actor: DocumentActor): Promise<boolean>;
}

interface AttachmentWire {
  id: string;
  name: string;
  mediaType: string;
  content: Buffer;
}

interface DocumentWire {
  version: number;
  content: Buffer;
  digest: string;
  format: string;
  sourceName: string;
}

interface ProposalWire {
  id: string;
  baseVersion: number;
  digest: string;
  content: Buffer;
  metadata: unknown;
  status: string;
}

interface ReceiptWire {
  key: string;
  digest: string;
  response: unknown;
}

interface CommitRequestWire {
  expectedVersion: number;
  revision: DocumentWire | null;
  proposals: ProposalWire[];
  receipt: ReceiptWire;
}

const INVALID = new DocumentError('document_invalid', 'document: invalid request');
const NOT_FOUND = new DocumentError('document_not_found', 'document: not found');

function writeHostError(reply: FastifyReply, error: unknown, status = 0): void {
  let code = 'document_unavailable';
  let resolved = status;
  if (resolved === 0) {
    if (error instanceof DocumentError) {
      switch (error.code) {
        case 'document_invalid':
          resolved = 400;
          code = 'invalid_request';
          break;
        case 'document_not_found':
          resolved = 404;
          code = 'not_found';
          break;
        case 'document_version_conflict':
          resolved = 409;
          code = 'version_conflict';
          break;
        case 'document_identity_conflict':
          resolved = 409;
          code = 'identity_conflict';
          break;
        case 'document_idempotency_conflict':
          resolved = 409;
          code = 'idempotency_conflict';
          break;
      }
    } else {
      resolved = 503;
    }
  } else if (resolved === 401) {
    code = 'unauthorized';
  } else if (resolved === 403) {
    code = 'forbidden';
  }
  void reply
    .code(resolved)
    .send({ code, ...(error instanceof DocumentResourceError ? { message: error.message } : {}) });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function strictKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/** Go json.Unmarshal into string: null keeps the zero value, else string only. */
function wireString(parent: Record<string, unknown>, key: string): string | null {
  const value = parent[key];
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : null;
}

/** Go json.Unmarshal into int64: null keeps zero, else an integer number. */
function wireInt(parent: Record<string, unknown>, key: string): number | null {
  const value = parent[key];
  if (value === undefined || value === null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** Go []byte JSON decoding: standard base64 with mandatory padding. */
function wireBytes(value: unknown): Buffer | null {
  if (value === undefined || value === null) return Buffer.alloc(0);
  if (typeof value !== 'string') return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  return Buffer.from(value, 'base64');
}

function parseAttachmentWire(value: unknown): AttachmentWire | null {
  if (!isPlainObject(value) || !strictKeys(value, ['id', 'name', 'mediaType', 'content']))
    return null;
  const id = wireString(value, 'id');
  const name = wireString(value, 'name');
  const mediaType = wireString(value, 'mediaType');
  const content = wireBytes(value['content']);
  if (id === null || name === null || mediaType === null || content === null) return null;
  return { id, name, mediaType, content };
}

function parseDocumentWire(value: unknown): DocumentWire | null {
  if (
    !isPlainObject(value) ||
    !strictKeys(value, ['version', 'content', 'digest', 'format', 'sourceName'])
  )
    return null;
  const version = wireInt(value, 'version');
  const digest = wireString(value, 'digest');
  const format = wireString(value, 'format');
  const sourceName = wireString(value, 'sourceName');
  const content = wireBytes(value['content']);
  if (
    version === null ||
    digest === null ||
    format === null ||
    sourceName === null ||
    content === null
  )
    return null;
  return { version, digest, format, sourceName, content };
}

function parseProposalWire(value: unknown): ProposalWire | null {
  if (
    !isPlainObject(value) ||
    !strictKeys(value, ['id', 'baseVersion', 'digest', 'content', 'metadata', 'status'])
  )
    return null;
  const id = wireString(value, 'id');
  const baseVersion = wireInt(value, 'baseVersion');
  const digest = wireString(value, 'digest');
  const status = wireString(value, 'status');
  const content = wireBytes(value['content']);
  if (id === null || baseVersion === null || digest === null || status === null || content === null)
    return null;
  return { id, baseVersion, digest, status, content, metadata: value['metadata'] };
}

function parseReceiptWire(value: unknown): ReceiptWire | null {
  if (value === undefined || value === null) return { key: '', digest: '', response: undefined };
  if (!isPlainObject(value) || !strictKeys(value, ['key', 'digest', 'response'])) return null;
  const key = wireString(value, 'key');
  const digest = wireString(value, 'digest');
  if (key === null || digest === null) return null;
  return { key, digest, response: value['response'] };
}

function parseCommitRequestWire(value: unknown): CommitRequestWire | null {
  if (
    !isPlainObject(value) ||
    !strictKeys(value, ['expectedVersion', 'revision', 'proposals', 'receipt'])
  )
    return null;
  const expectedVersion = wireInt(value, 'expectedVersion');
  if (expectedVersion === null) return null;
  const rawRevision = value['revision'];
  let revision: DocumentWire | null = null;
  if (rawRevision !== undefined && rawRevision !== null) {
    revision = parseDocumentWire(rawRevision);
    if (revision === null) return null;
  }
  const proposals: ProposalWire[] = [];
  const rawProposals = value['proposals'];
  if (rawProposals !== undefined && rawProposals !== null) {
    if (!Array.isArray(rawProposals)) return null;
    for (const element of rawProposals) {
      const proposal = parseProposalWire(element);
      if (proposal === null) return null;
      proposals.push(proposal);
    }
  }
  const receipt = parseReceiptWire(value['receipt']);
  if (receipt === null) return null;
  return { expectedVersion, revision, proposals, receipt };
}

function firstQueryValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
}

function grantsEqual(left: DocumentGrant, right: DocumentGrant): boolean {
  return (
    left.documentId === right.documentId &&
    left.version === right.version &&
    left.digest === right.digest &&
    left.format === right.format &&
    left.slideId === right.slideId &&
    left.elementId === right.elementId &&
    left.blockId === right.blockId &&
    left.sheetId === right.sheetId &&
    left.cell === right.cell &&
    left.range === right.range &&
    left.startCharacter === right.startCharacter &&
    left.endCharacter === right.endCharacter &&
    left.page === right.page &&
    left.annotationId === right.annotationId &&
    left.region.coordinateSpace === right.region.coordinateSpace &&
    left.region.xMinPt === right.region.xMinPt &&
    left.region.yMinPt === right.region.yMinPt &&
    left.region.xMaxPt === right.region.xMaxPt &&
    left.region.yMaxPt === right.region.yMaxPt
  );
}

/** Legacy documentGrant: select the sealed grant for this document. */
function selectDocumentGrant(
  grants: readonly DocumentGrant[],
  documentId: string
): DocumentGrant | null {
  let selected: DocumentGrant | null = null;
  const versions = new Map<number, string>();
  for (const grant of grants) {
    if (grant.documentId !== documentId) continue;
    const seenDigest = versions.get(grant.version);
    if (seenDigest !== undefined && seenDigest !== grant.digest) return null;
    versions.set(grant.version, grant.digest);
    if (selected !== null && selected.format !== grant.format) return null;
    if (selected !== null && selected.version > grant.version) continue;
    selected = grant;
  }
  return selected;
}

interface NarrowedClaims {
  claims: HostClaims;
  grant: DocumentGrant | null;
  invocation: InvocationScope;
  documentId: string;
}

function allowsDocumentCreation(input: CommitRequestWire): boolean {
  return (
    input.expectedVersion === 0 &&
    input.revision !== null &&
    input.revision.version === 1 &&
    input.proposals.length === 0
  );
}

function invocationAllowsAttachment(scope: InvocationScope, attachmentId: string): boolean {
  if (!validId(attachmentId) || !validInvocationScope(scope)) return false;
  return scope.attachmentIds.includes(attachmentId);
}

function invocationAllowsCommit(input: CommitRequestWire, scope: InvocationScope): boolean {
  if (!validInvocationScope(scope) || scope.effect !== 'write' || scope.documentId === '') {
    return false;
  }
  if (input.revision !== null && input.expectedVersion > 0) {
    switch (scope.operation) {
      case 'transact':
      case 'compose':
      case 'confirm':
      case 'undo':
      case 'redo':
      case 'startgeneration':
      case 'generatepage':
      case 'updateoutline':
        break;
      default:
        return false;
    }
  }
  const partialConfirm = scope.operation === 'confirm' && input.proposals.length === 2;
  if (partialConfirm) {
    if (
      input.revision === null ||
      (input.revision.format !== 'markdown' &&
        input.revision.format !== 'text' &&
        input.revision.format !== 'code' &&
        input.revision.format !== 'docx' &&
        input.revision.format !== 'xlsx')
    ) {
      return false;
    }
    // A partial source, Word, or workbook decision may create one pending
    // proposal, bound to the reviewed proposal and this call's receipt.
    const continuationId = `proposal-${documentDigest(
      Buffer.from(`${scope.proposalId}\x00${input.receipt.key}`, 'utf8')
    ).slice(0, 40)}`;
    let original = false;
    let continuation = false;
    for (const proposal of input.proposals) {
      if (
        proposal.id === scope.proposalId &&
        proposal.status === 'partially_committed' &&
        proposal.baseVersion === input.expectedVersion
      ) {
        original = true;
      } else if (
        proposal.id === continuationId &&
        proposal.status === 'pending' &&
        proposal.baseVersion === input.revision.version
      ) {
        continuation = true;
      } else {
        return false;
      }
    }
    if (!original || !continuation) return false;
  }
  for (const proposal of input.proposals) {
    switch (scope.operation) {
      case 'propose':
        if (input.revision !== null || proposal.status !== 'pending') return false;
        break;
      case 'confirm':
        if (
          !partialConfirm &&
          (proposal.id !== scope.proposalId ||
            proposal.status !== 'committed' ||
            input.revision === null)
        )
          return false;
        break;
      case 'reject':
        if (
          proposal.id !== scope.proposalId ||
          proposal.status !== 'rejected' ||
          input.revision !== null
        )
          return false;
        break;
      default:
        return false;
    }
  }
  if (input.expectedVersion === 0) {
    return scope.allowDocumentCreation && allowsDocumentCreation(input);
  }
  if (scope.baseVersion > 0) return input.expectedVersion === scope.baseVersion;
  return scope.allowDocumentCreation && input.revision === null && input.proposals.length === 0;
}

function grantAllowsCommit(
  input: CommitRequestWire,
  grant: DocumentGrant,
  invocation: InvocationScope
): boolean {
  if (
    input.expectedVersion !== grant.version ||
    (!isZeroInvocationScope(invocation) && invocation.effect !== 'write')
  ) {
    return false;
  }
  if (input.revision !== null) {
    // A reviewed selection is saved only by an explicitly invoked transact;
    // the grant alone permits candidates, never revision writes.
    return (
      validInvocationScope(invocation) &&
      invocation.operation === 'transact' &&
      invocation.effect === 'write' &&
      invocation.documentId === grant.documentId &&
      !invocation.allowDocumentCreation &&
      (invocation.baseVersion === 0 ||
        (invocation.baseVersion === grant.version && invocation.baseDigest === grant.digest)) &&
      input.revision.version === grant.version + 1 &&
      input.proposals.length === 0
    );
  }
  if (
    !isZeroInvocationScope(invocation) &&
    input.proposals.length > 0 &&
    invocation.operation !== 'propose'
  )
    return false;
  for (const proposal of input.proposals) {
    if (proposal.baseVersion !== grant.version || proposal.status !== 'pending') return false;
  }
  return true;
}

function documentMatchesGrant(
  document: { id: string; version: number; digest: string },
  grant: DocumentGrant
): boolean {
  return (
    document.id === grant.documentId &&
    document.version === grant.version &&
    document.digest === grant.digest
  );
}

function documentMatchesInvocation(
  document: { id: string; version: number; digest: string },
  scope: InvocationScope
): boolean {
  return (
    document.id === scope.documentId &&
    document.version === scope.baseVersion &&
    document.digest === scope.baseDigest
  );
}

function toCommitRequest(input: CommitRequestWire, documentId: string): DocumentCommitRequest {
  return {
    expectedVersion: input.expectedVersion,
    revision:
      input.revision === null
        ? null
        : {
            id: documentId,
            version: input.revision.version,
            content: input.revision.content,
            digest: input.revision.digest,
            format: input.revision.format as DocumentFormat,
            sourceName: input.revision.sourceName
          },
    proposals: input.proposals.map((proposal) => ({
      id: proposal.id,
      baseVersion: proposal.baseVersion,
      digest: proposal.digest,
      content: proposal.content,
      metadata: proposal.metadata,
      status: proposal.status as ProposalStatus
    })),
    receipt: {
      key: input.receipt.key,
      digest: input.receipt.digest,
      response: input.receipt.response
    }
  };
}

function attachmentWireJson(attachment: {
  id: string;
  name: string;
  mediaType: string;
  content: Buffer;
}): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType
  };
  if (attachment.content.length > 0) wire['content'] = attachment.content.toString('base64');
  return wire;
}

function documentWireJson(document: {
  version: number;
  content: Uint8Array;
  digest: string;
  format: string;
  sourceName: string;
}): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    version: document.version,
    content: Buffer.from(document.content).toString('base64'),
    digest: document.digest
  };
  if (document.format !== '') wire['format'] = document.format;
  if (document.sourceName !== '') wire['sourceName'] = document.sourceName;
  return wire;
}

function proposalWireJson(proposal: {
  id: string;
  baseVersion: number;
  digest: string;
  content: Uint8Array;
  metadata: unknown;
  status: string;
}): Record<string, unknown> {
  return {
    id: proposal.id,
    baseVersion: proposal.baseVersion,
    digest: proposal.digest,
    content: Buffer.from(proposal.content).toString('base64'),
    metadata: proposal.metadata,
    status: proposal.status
  };
}

function receiptWireJson(receipt: {
  key: string;
  digest: string;
  response: unknown;
}): Record<string, unknown> {
  return { key: receipt.key, digest: receipt.digest, response: receipt.response };
}

export function registerDocumentHostRoutes(
  app: FastifyInstance,
  options: DocumentHostRouteOptions
): void {
  const { store, attachments, tokens } = options;

  void app.register(
    async (scope) => {
      scope.addHook('onRequest', async (_request, reply) => {
        void reply.header('cache-control', 'no-store');
      });

      // Legacy decodeHostJSON: any content type is treated as a JSON body;
      // parse failures and oversize bodies answer invalid_request. Fastify's
      // built-in text/plain parser is overridden to keep that parity.
      const parseJsonBody = (
        _request: unknown,
        payload: NodeJS.ReadableStream,
        done: (error: Error | null, body?: unknown) => void
      ): void => {
        const chunks: Buffer[] = [];
        payload.on('data', (chunk: Buffer) => chunks.push(chunk));
        payload.on('error', (error: Error) => {
          done(error);
        });
        payload.on('end', () => {
          try {
            done(null, JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
          } catch {
            done(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
          }
        });
      };
      scope.addContentTypeParser('*', parseJsonBody);
      scope.addContentTypeParser('text/plain', parseJsonBody);
      scope.setErrorHandler((error, _request, reply) => {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 400 || statusCode === 413 || statusCode === 415) {
          writeHostError(reply, INVALID);
          return;
        }
        scope.log.error({ err: error }, 'document host route failed');
        writeHostError(reply, error);
      });

      async function hostClaims(
        request: FastifyRequest,
        reply: FastifyReply
      ): Promise<HostClaims | null> {
        const header = request.headers.authorization;
        const authorization = typeof header === 'string' ? header : '';
        if (
          !authorization.startsWith('Bearer ') ||
          authorization.slice('Bearer '.length).includes(' ')
        ) {
          writeHostError(reply, INVALID, 401);
          return null;
        }
        let claims: HostClaims;
        try {
          claims = tokens.resolveHostToken(authorization.slice('Bearer '.length));
        } catch {
          writeHostError(reply, INVALID, 401);
          return null;
        }
        if (!validHostClaims(claims)) {
          writeHostError(reply, INVALID, 401);
          return null;
        }
        try {
          if (!(await options.authorizeActor(claims.actor))) {
            writeHostError(reply, INVALID, 403);
            return null;
          }
        } catch {
          writeHostError(reply, new Error('Document subject authority unavailable'));
          return null;
        }
        return claims;
      }

      async function documentClaims(
        request: FastifyRequest,
        reply: FastifyReply
      ): Promise<NarrowedClaims | null> {
        const claims = await hostClaims(request, reply);
        if (claims === null) return null;
        const { documentID } = request.params as { documentID: string };
        if (!validId(documentID)) {
          writeHostError(reply, NOT_FOUND);
          return null;
        }
        if (claims.grants.length !== 0) {
          const selected = selectDocumentGrant(claims.grants, documentID);
          if (selected === null) {
            writeHostError(reply, NOT_FOUND);
            return null;
          }
          let grant = selected;
          const invocation = claims.invocation;
          if (!isZeroInvocationScope(invocation)) {
            if (!validInvocationScope(invocation) || invocation.documentId !== documentID) {
              writeHostError(reply, NOT_FOUND);
              return null;
            }
            if (invocation.baseVersion > 0) {
              if (
                invocation.baseVersion < grant.version ||
                (invocation.baseVersion === grant.version && invocation.baseDigest !== grant.digest)
              ) {
                writeHostError(reply, NOT_FOUND);
                return null;
              }
              grant = { ...grant, version: invocation.baseVersion, digest: invocation.baseDigest };
            }
          }
          return { claims, grant, invocation, documentId: documentID };
        }
        if (
          !validInvocationScope(claims.invocation) ||
          claims.invocation.documentId !== documentID
        ) {
          writeHostError(reply, NOT_FOUND);
          return null;
        }
        return { claims, grant: null, invocation: claims.invocation, documentId: documentID };
      }

      async function validateGrantDocument(
        actor: DocumentActor,
        grant: DocumentGrant
      ): Promise<void> {
        const document = await store.readDocument(actor, grant.documentId, grant.version);
        if (!documentMatchesGrant(document, grant)) throw NOT_FOUND;
      }

      async function validateInvocationDocument(
        actor: DocumentActor,
        scope: InvocationScope
      ): Promise<void> {
        const document = await store.readDocument(actor, scope.documentId, scope.baseVersion);
        if (!documentMatchesInvocation(document, scope)) throw NOT_FOUND;
      }

      scope.get('/attachments', async (request, reply) => {
        const claims = await hostClaims(request, reply);
        if (claims === null) return;
        const attachmentId = firstQueryValue((request.query as Record<string, unknown>)['id']);
        if (
          claims.grants.length !== 0 ||
          !invocationAllowsAttachment(claims.invocation, attachmentId)
        ) {
          writeHostError(reply, NOT_FOUND);
          return;
        }
        try {
          const attachment = await attachments.read(claims.actor, attachmentId);
          await reply.send(attachmentWireJson(attachment));
        } catch (error) {
          writeHostError(reply, error);
        }
      });

      scope.post(
        '/attachments',
        { bodyLimit: documentByteBudget() * 2 },
        async (request, reply) => {
          const claims = await hostClaims(request, reply);
          if (claims === null) return;
          const input = parseAttachmentWire(request.body);
          const idempotencyHeader = request.headers['idempotency-key'];
          if (
            input === null ||
            !validId(input.id) ||
            input.name === '' ||
            input.mediaType === '' ||
            input.content.length === 0 ||
            idempotencyHeader !== input.id ||
            claims.grants.length !== 0 ||
            claims.invocation.publishAttachmentId !== input.id
          ) {
            writeHostError(reply, INVALID);
            return;
          }
          try {
            assertDocumentResources(input.content.length, '附件发布');
            const published = await attachments.publish(claims.actor, input);
            await reply.send(
              attachmentWireJson({ ...published, id: published.artifactId ?? published.id })
            );
          } catch (error) {
            writeHostError(reply, error);
          }
        }
      );

      scope.post('/invocations/verify', { bodyLimit: 32 * 1024 }, async (request, reply) => {
        const claims = await hostClaims(request, reply);
        if (claims === null) return;
        const body = request.body;
        const input =
          isPlainObject(body) &&
          strictKeys(body, ['operation', 'idempotencyKey', 'argumentsDigest', 'grants'])
            ? {
                operation: wireString(body, 'operation'),
                idempotencyKey: wireString(body, 'idempotencyKey'),
                argumentsDigest: wireString(body, 'argumentsDigest'),
                grants: body['grants']
              }
            : null;
        if (
          input === null ||
          input.operation === null ||
          input.idempotencyKey === null ||
          input.argumentsDigest === null ||
          claims.idempotencyKey === '' ||
          !validInvocationScope(claims.invocation) ||
          input.operation !== claims.invocation.operation ||
          input.idempotencyKey !== claims.idempotencyKey ||
          input.argumentsDigest !== claims.argumentsDigest
        ) {
          writeHostError(reply, INVALID, 403);
          return;
        }
        // Compare the ordered selection authority with the signed grants.
        const rawGrants = input.grants;
        const supplied: unknown[] = [];
        if (rawGrants !== undefined && rawGrants !== null) {
          if (!Array.isArray(rawGrants)) {
            writeHostError(reply, INVALID, 403);
            return;
          }
          supplied.push(...rawGrants);
        }
        const grantsMatch =
          claims.grants.length === supplied.length &&
          supplied.length <= 16 &&
          supplied.every((raw, index) => {
            const grant = grantFromWire(raw);
            return grant !== null && validGrant(grant) && grantsEqual(grant, claims.grants[index]!);
          });
        if (!grantsMatch) {
          writeHostError(reply, INVALID, 403);
          return;
        }
        const artifactId = codeArtifactId(claims);
        const response: Record<string, unknown> = {
          tenantId: claims.actor.tenantId,
          actorId: claims.actor.userId,
          installationId: claims.installationId,
          turnId: claims.turnId,
          callId: claims.callId,
          operation: claims.invocation.operation,
          effect: claims.invocation.effect,
          idempotencyKey: claims.idempotencyKey,
          argumentsDigest: claims.argumentsDigest
        };
        if (artifactId !== '') response['artifactId'] = artifactId;
        await reply.send(response);
      });

      scope.post('/artifacts', { bodyLimit: documentByteBudget() * 2 }, async (request, reply) => {
        const claims = await hostClaims(request, reply);
        if (claims === null) return;
        const identifier = codeArtifactId(claims);
        if (identifier === '') {
          writeHostError(reply, INVALID, 403);
          return;
        }
        const input = parseAttachmentWire(request.body);
        const idempotencyHeader = request.headers['idempotency-key'];
        if (
          input === null ||
          input.id !== identifier ||
          idempotencyHeader !== identifier ||
          input.mediaType !== 'application/zip' ||
          input.name !== input.name.split('/').pop() ||
          input.name.length > 240 ||
          !input.name.endsWith('.zip') ||
          input.name.includes('\\') ||
          input.name.includes('\x00') ||
          input.name.includes('\r') ||
          input.name.includes('\n') ||
          input.content.length === 0 ||
          !validCodeArchive(input.content)
        ) {
          writeHostError(reply, INVALID);
          return;
        }
        try {
          const published = await attachments.publish(claims.actor, {
            id: identifier,
            name: input.name,
            mediaType: input.mediaType,
            content: input.content
          });
          await reply.send(
            attachmentWireJson({ ...published, id: published.artifactId ?? published.id })
          );
        } catch (error) {
          writeHostError(reply, error);
        }
      });

      scope.get('/documents/:documentID', async (request, reply) => {
        const narrowed = await documentClaims(request, reply);
        if (narrowed === null) return;
        const { claims, grant, invocation } = narrowed;
        let version = 0;
        const rawVersion = firstQueryValue((request.query as Record<string, unknown>)['version']);
        if (rawVersion !== '') {
          if (!/^[+-]?[0-9]+$/.test(rawVersion)) {
            writeHostError(reply, INVALID);
            return;
          }
          const parsed = Number(rawVersion);
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            writeHostError(reply, INVALID);
            return;
          }
          version = parsed;
        }
        if (grant === null && version > 0 && version === invocation.readVersion) {
          try {
            const document = await store.readDocument(claims.actor, narrowed.documentId, version);
            if (
              document.id !== narrowed.documentId ||
              document.version !== version ||
              document.digest !== invocation.readDigest
            ) {
              throw NOT_FOUND;
            }
            await reply.send(documentWireJson(document));
          } catch (error) {
            writeHostError(reply, error);
          }
          return;
        }
        if (grant !== null) {
          if (version !== 0 && version !== grant.version) {
            writeHostError(reply, NOT_FOUND);
            return;
          }
          version = grant.version;
        } else if (invocation.baseVersion > 0) {
          if (version !== 0 && version !== invocation.baseVersion) {
            writeHostError(reply, NOT_FOUND);
            return;
          }
          version = invocation.baseVersion;
        }
        try {
          const document = await store.readDocument(claims.actor, narrowed.documentId, version);
          if (grant !== null && !documentMatchesGrant(document, grant)) throw NOT_FOUND;
          if (invocation.baseVersion > 0 && !documentMatchesInvocation(document, invocation))
            throw NOT_FOUND;
          await reply.send(documentWireJson(document));
        } catch (error) {
          writeHostError(reply, error);
        }
      });

      scope.get('/documents/:documentID/proposals', async (request, reply) => {
        const narrowed = await documentClaims(request, reply);
        if (narrowed === null) return;
        const { claims, grant, invocation } = narrowed;
        try {
          if (grant !== null) {
            await validateGrantDocument(claims.actor, grant);
          } else if (invocation.baseVersion > 0) {
            await validateInvocationDocument(claims.actor, invocation);
          }
        } catch (error) {
          writeHostError(reply, error);
          return;
        }
        const proposalId = firstQueryValue((request.query as Record<string, unknown>)['id']);
        if (proposalId !== '') {
          if (invocation.proposalId !== '' && proposalId !== invocation.proposalId) {
            writeHostError(reply, NOT_FOUND);
            return;
          }
          try {
            const proposal = await store.readProposal(
              claims.actor,
              narrowed.documentId,
              proposalId
            );
            if (grant !== null && proposal.baseVersion !== grant.version) throw NOT_FOUND;
            if (
              invocation.proposalId === '' &&
              invocation.baseVersion > 0 &&
              proposal.baseVersion !== invocation.baseVersion
            )
              throw NOT_FOUND;
            await reply.send(proposalWireJson(proposal));
          } catch (error) {
            writeHostError(reply, error);
          }
          return;
        }
        if (invocation.proposalId !== '') {
          writeHostError(reply, NOT_FOUND);
          return;
        }
        try {
          const proposals = await store.listProposals(claims.actor, narrowed.documentId);
          const wire = proposals
            .filter((proposal) => {
              if (grant !== null && proposal.baseVersion !== grant.version) return false;
              if (
                invocation.operation !== 'listproposals' &&
                invocation.baseVersion > 0 &&
                proposal.baseVersion !== invocation.baseVersion
              )
                return false;
              return true;
            })
            .map(proposalWireJson);
          await reply.send({ proposals: wire });
        } catch (error) {
          writeHostError(reply, error);
        }
      });

      scope.get('/documents/:documentID/receipts/:key', async (request, reply) => {
        const narrowed = await documentClaims(request, reply);
        if (narrowed === null) return;
        const { key } = request.params as { key: string };
        if (narrowed.claims.idempotencyKey !== '' && key !== narrowed.claims.idempotencyKey) {
          writeHostError(reply, NOT_FOUND);
          return;
        }
        try {
          const receipt = await store.readReceipt(narrowed.claims.actor, narrowed.documentId, key);
          await reply.send(receiptWireJson(receipt));
        } catch (error) {
          writeHostError(reply, error);
        }
      });

      scope.post(
        '/documents/:documentID/commit',
        { bodyLimit: documentByteBudget() * 3 },
        async (request, reply) => {
          const narrowed = await documentClaims(request, reply);
          if (narrowed === null) return;
          const { claims, grant, invocation } = narrowed;
          const input = parseCommitRequestWire(request.body);
          if (input === null) {
            writeHostError(reply, INVALID);
            return;
          }
          const idempotencyHeader = request.headers['idempotency-key'];
          if (
            !validId(input.receipt.key) ||
            idempotencyHeader !== input.receipt.key ||
            (claims.idempotencyKey !== '' && input.receipt.key !== claims.idempotencyKey)
          ) {
            writeHostError(reply, INVALID);
            return;
          }
          if (grant === null) {
            if (!invocationAllowsCommit(input, invocation)) {
              writeHostError(reply, NOT_FOUND);
              return;
            }
            if (invocation.baseVersion > 0) {
              try {
                await validateInvocationDocument(claims.actor, invocation);
              } catch (error) {
                writeHostError(reply, error);
                return;
              }
            }
          } else {
            let grantError: unknown = null;
            try {
              await validateGrantDocument(claims.actor, grant);
            } catch (error) {
              grantError = error;
            }
            if (grantError !== null || !grantAllowsCommit(input, grant, claims.invocation)) {
              writeHostError(reply, NOT_FOUND);
              return;
            }
          }
          try {
            const result = await store.commitBatch(
              claims.actor,
              narrowed.documentId,
              toCommitRequest(input, narrowed.documentId)
            );
            await reply.send({
              receipt: receiptWireJson(result.receipt),
              replayed: result.replayed
            });
          } catch (error) {
            writeHostError(reply, error);
          }
        }
      );

      scope.post(
        '/documents/:documentID/preview',
        { bodyLimit: documentByteBudget() * 2 },
        async (request, reply) => {
          const narrowed = await documentClaims(request, reply);
          if (narrowed === null) return;
          const { claims, grant, invocation } = narrowed;
          if (invocation.operation !== 'render' || invocation.effect !== 'read') {
            writeHostError(reply, INVALID);
            return;
          }
          const version = grant === null ? invocation.baseVersion : grant.version;
          const digest = grant === null ? invocation.baseDigest : grant.digest;
          const body = request.body;
          let input: { version: number; digest: string; content: Buffer } | null = null;
          if (isPlainObject(body) && strictKeys(body, ['version', 'digest', 'content'])) {
            const inputVersion = wireInt(body, 'version');
            const inputDigest = wireString(body, 'digest');
            const inputContent = wireBytes(body['content']);
            if (inputVersion !== null && inputDigest !== null && inputContent !== null) {
              input = { version: inputVersion, digest: inputDigest, content: inputContent };
            }
          }
          if (
            input === null ||
            version < 1 ||
            input.version !== version ||
            input.digest !== digest ||
            input.content.length === 0
          ) {
            writeHostError(reply, INVALID);
            return;
          }
          let pinned;
          try {
            pinned = await store.readDocument(claims.actor, narrowed.documentId, version);
          } catch {
            writeHostError(
              reply,
              new DocumentError('document_version_conflict', 'document: version conflict')
            );
            return;
          }
          if (pinned.version !== version || pinned.digest !== digest) {
            writeHostError(
              reply,
              new DocumentError('document_version_conflict', 'document: version conflict')
            );
            return;
          }
          // The plugin cannot supply a publication ID, path, media type or owner.
          let name = 'preview.svg';
          let mediaType = 'image/svg+xml';
          if (input.content.subarray(0, 5).toString('latin1') === '%PDF-') {
            if (!input.content.equals(pinned.content)) {
              writeHostError(reply, INVALID);
              return;
            }
            name = 'preview.pdf';
            mediaType = 'application/pdf';
          } else if (!validSvgPreview(input.content)) {
            writeHostError(reply, INVALID);
            return;
          }
          const id = `document-preview-${documentDigest(
            Buffer.concat([
              Buffer.from(`${narrowed.documentId}\x00${digest}\x00`, 'utf8'),
              input.content
            ])
          ).slice(0, 40)}`;
          try {
            const published = await attachments.publish(claims.actor, {
              id,
              name,
              mediaType,
              content: input.content
            });
            await reply.send(
              attachmentWireJson({ ...published, id: published.artifactId ?? published.id })
            );
          } catch (error) {
            writeHostError(reply, error);
          }
        }
      );
    },
    { prefix: '/host/v1' }
  );
}
