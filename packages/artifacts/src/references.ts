/**
 * Artifact reference protection.
 *
 * Content-addressed bytes are physically shared across tenants and logical
 * owners; the artifact metadata row is only one of the things that can pin
 * them. Session resource links, delivery manifests, document revisions and
 * project files all resolve `(resourceId, versionRef)` through the artifact
 * authority, so the GC path must ask those authorities before deleting bytes
 * or dropping a row's blob key.
 *
 * `retained()` is consulted on every destructive step. It is deliberately
 * read-only: this package never mutates another domain's references. The
 * `ArtifactReferenceIndex` is the opt-in durable declaration channel for
 * domains that have no natural lookup into the artifact tables; `ArtifactService`
 * accepts either through the same guard port.
 */

export interface ArtifactReferenceFact {
  tenantId: string;
  artifactId: string;
  digest: string | null;
  blobKey: string | null;
}

export interface ArtifactReferenceRetainer {
  /**
   * True when ANY authority still resolves these bytes/this record — across
   * tenants, because blob keys are shared; expiresAt only stops a retained
   * declaration, never a real domain fact.
   */
  retained(fact: ArtifactReferenceFact): Promise<boolean>;
}

export interface ArtifactRetainInput extends ArtifactReferenceFact {
  referenceId: string;
  /** Declaring domain, e.g. 'session', 'document', 'project'. */
  owner: string;
  /** null = until explicitly released. */
  expiresAt?: Date | null;
  createdAt?: Date;
  metadata?: Record<string, unknown>;
}

export interface ArtifactReferenceRecord extends ArtifactRetainInput {
  createdAt: Date;
  expiresAt: Date | null;
}

export interface ArtifactReferenceIndex extends ArtifactReferenceRetainer {
  /** Idempotent on (tenantId, referenceId); a re-declaration refreshes expiry. */
  retain(input: ArtifactRetainInput): Promise<void>;
  release(tenantId: string, referenceId: string): Promise<boolean>;
  list(tenantId: string, artifactId: string): Promise<ArtifactReferenceRecord[]>;
  /** Drop declarations whose validity window ended; returns rows removed. */
  sweepExpired(now: Date): Promise<number>;
}

const matches = (record: ArtifactReferenceRecord, fact: ArtifactReferenceFact): boolean =>
  (record.tenantId === fact.tenantId && record.artifactId === fact.artifactId) ||
  (fact.digest !== null && record.digest === fact.digest) ||
  (fact.blobKey !== null && record.blobKey === fact.blobKey);

/**
 * In-process index for tests and single-node setups without a database. Same
 * semantics as the SQLite index; deliberately not shared between processes.
 */
export class InMemoryArtifactReferenceIndex implements ArtifactReferenceIndex {
  private readonly records = new Map<string, ArtifactReferenceRecord>();

  private key(tenantId: string, referenceId: string): string {
    return `${tenantId}\u0000${referenceId}`;
  }

  retain(input: ArtifactRetainInput): Promise<void> {
    this.records.set(
      this.key(input.tenantId, input.referenceId),
      structuredClone({
        ...input,
        createdAt: input.createdAt ?? new Date(),
        expiresAt: input.expiresAt ?? null
      })
    );
    return Promise.resolve();
  }

  release(tenantId: string, referenceId: string): Promise<boolean> {
    return Promise.resolve(this.records.delete(this.key(tenantId, referenceId)));
  }

  retained(fact: ArtifactReferenceFact): Promise<boolean> {
    const now = Date.now();
    for (const record of this.records.values()) {
      if (record.expiresAt !== null && record.expiresAt.getTime() <= now) continue;
      if (matches(record, fact)) return Promise.resolve(true);
    }
    return Promise.resolve(false);
  }

  list(tenantId: string, artifactId: string): Promise<ArtifactReferenceRecord[]> {
    return Promise.resolve(
      structuredClone(
        [...this.records.values()].filter(
          (record) => record.tenantId === tenantId && record.artifactId === artifactId
        )
      )
    );
  }

  sweepExpired(now: Date): Promise<number> {
    let removed = 0;
    for (const [key, record] of this.records) {
      if (record.expiresAt !== null && record.expiresAt.getTime() <= now.getTime()) {
        this.records.delete(key);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }
}
