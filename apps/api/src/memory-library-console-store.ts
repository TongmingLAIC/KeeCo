import { createHash } from 'node:crypto';
import { credentialKey, CredentialError, type CredentialStore } from '@keeco/credentials';
import { type SqlAuthorizationAuditStore } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { McpBoundaryError } from '@keeco/protocol-mcp';
import type { SecretsBox } from '@keeco/secrets';
import type { StorageTransaction } from '@keeco/storage/driver';
import { z } from 'zod';

export interface MemoryConsoleBinding {
  tenantId: string;
  /** Authenticated account on Web, authoritative device owner on the local host. */
  accountId: string;
  userId: string;
  workspaceId: string;
  installationId: string;
  componentId: string;
  controlVersion: number;
  packageDigest: string;
  approvalId: string;
  approvalRevision: number;
  approvalDigest: string;
  source: 'trusted-local' | 'http-session';
}

export type MemoryConsoleOwner = Pick<
  MemoryConsoleBinding,
  'tenantId' | 'accountId' | 'userId' | 'workspaceId' | 'installationId' | 'source'
>;

const targetSchema = z.object({
  url: z.string().min(1),
  workspace: z.string().min(1),
  addresses: z.array(z.string().min(1)).min(1),
  allowPrivateNetwork: z.boolean()
});
const recordSchema = z.object({
  revision: z.number().int().positive(),
  grant: z
    .object({
      target: targetSchema,
      seal: z.string(),
      sealedBearer: z.string(),
      approvalDigest: z.string().optional()
    })
    .nullable()
});
type RecordState = z.infer<typeof recordSchema>;
type Target = z.infer<typeof targetSchema>;
export interface MemoryConsoleGrant extends Target {
  bearer: string;
}

function digest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function ownerKey(b: MemoryConsoleOwner) {
  return credentialKey(
    'linkeemem-console',
    'library-' + digest([b.tenantId, b.accountId, b.workspaceId, b.installationId, b.source])
  );
}

function seal(b: MemoryConsoleBinding) {
  return digest([
    ownerKey(b),
    b.componentId,
    b.controlVersion,
    b.packageDigest,
    b.approvalId,
    b.approvalRevision,
    b.approvalDigest
  ]);
}

function tokenAad(binding: string, revision: number, target: Target) {
  return Buffer.from(
    JSON.stringify([
      'linkeemem-console',
      binding,
      revision,
      target.url,
      target.workspace,
      target.addresses,
      target.allowPrivateNetwork
    ])
  );
}

function record(raw: unknown): RecordState {
  return raw === undefined ? { revision: 0, grant: null } : recordSchema.parse(raw);
}

function describe(value: RecordState, binding: string) {
  return {
    revision: value.revision,
    stored: !!value.grant,
    grant: value.grant?.seal === binding ? value.grant.target : null
  };
}

export class MemoryConsoleStore {
  constructor(
    private readonly credentials: CredentialStore,
    private readonly secrets: () => Promise<SecretsBox>,
    private readonly audit: Pick<SqlAuthorizationAuditStore, 'appendStatement'>
  ) {}

  async status(binding: MemoryConsoleBinding) {
    const raw = await this.credentials.readRecord(binding.tenantId, ownerKey(binding));
    return describe(record(raw), seal(binding));
  }

  async ownerStatus(owner: MemoryConsoleOwner) {
    const state = record(await this.credentials.readRecord(owner.tenantId, ownerKey(owner)));
    return { revision: state.revision, grant: state.grant?.target ?? null };
  }

  private async change(
    binding: MemoryConsoleOwner,
    expected: number,
    action: 'save' | 'read' | 'revoke',
    work: (state: RecordState) => RecordState | undefined,
    readSeal?: string
  ) {
    const audit = async (
      tx: StorageTransaction,
      revision: number,
      approvalDigest: string | null
    ) => {
      const statement = this.audit.appendStatement({
        decisionId: newEntityId(),
        at: await tx.now(),
        action: 'memory.console.' + action,
        resourceType: 'memory-console',
        resourceId: binding.installationId,
        scopeTenantId: binding.tenantId,
        scopeUserId: binding.userId,
        principalKind: binding.source === 'trusted-local' ? 'local-owner' : 'account',
        principalId: binding.accountId,
        effect: 'allow',
        reason: null,
        policyVersion: approvalDigest,
        expiresAt: null,
        obligations: [],
        initiatorKind: null,
        initiatorId: null,
        representedKind: null,
        representedId: null,
        delegationId: null,
        callId: null,
        attemptId: null,
        generation: null,
        operationVersion: String(revision),
        supersedesDecisionId: null
      });
      await tx.transaction([statement]);
    };
    try {
      const stored = await this.credentials.transactRecord(
        binding.tenantId,
        ownerKey(binding),
        async (raw, tx) => {
          if (!tx) throw new McpBoundaryError('console_audit_unavailable');
          const current = record(raw);
          if (current.revision !== expected) throw new McpBoundaryError('console_grant_changed');
          const next = work(current);
          if (
            next ||
            (action === 'read' && current.grant?.seal === readSeal && readSeal !== undefined)
          ) {
            await audit(
              tx,
              (next ?? current).revision,
              (next?.grant ?? current.grant)?.approvalDigest ?? null
            );
          }
          return next;
        }
      );
      return record(stored);
    } catch (error) {
      if (error instanceof CredentialError && error.code === 'credential_conflict')
        throw new McpBoundaryError('console_grant_changed');
      throw error;
    }
  }

  async save(binding: MemoryConsoleBinding, expected: number, grant: MemoryConsoleGrant) {
    const target = targetSchema.parse(grant);
    const bindingSeal = seal(binding);
    const revision = expected + 1;
    if (!grant.bearer) throw new McpBoundaryError('console_bearer_required');
    const box = await this.secrets();
    const sealedBearer = box.encrypt(grant.bearer, tokenAad(bindingSeal, revision, target));
    const state = await this.change(binding, expected, 'save', () => ({
      revision,
      grant: { target, seal: bindingSeal, sealedBearer, approvalDigest: binding.approvalDigest }
    }));
    return describe(state, bindingSeal);
  }

  async revoke(binding: MemoryConsoleOwner, expected: number) {
    const state = await this.change(binding, expected, 'revoke', (current) =>
      current.grant ? { revision: current.revision + 1, grant: null } : undefined
    );
    return { revision: state.revision, stored: false, grant: null };
  }

  async read(binding: MemoryConsoleBinding, expected: number) {
    const box = await this.secrets();
    const state = await this.change(binding, expected, 'read', () => undefined, seal(binding));
    const stored = state.grant;
    if (!stored || stored.seal !== seal(binding)) return { revision: state.revision, grant: null };
    const bearer = box.decrypt(
      stored.sealedBearer,
      tokenAad(stored.seal, state.revision, stored.target)
    );
    return { revision: state.revision, grant: { ...stored.target, bearer } };
  }
}
