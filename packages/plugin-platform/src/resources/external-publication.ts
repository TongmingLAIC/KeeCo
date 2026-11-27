import { isEntityId, newEntityId } from '@keeco/ids';
import {
  appStoreExternalComponentSchema,
  appStoreOwnerSchema,
  type AppStoreOwner,
  type AppStoreExternalPublicationQuery
} from '@keeco/contracts';
import type { ArtifactService } from '@keeco/artifacts';
import { AppStoreError, type AppStoreCatalog } from './catalog.js';
import { sameOwner } from './admission.js';
import {
  digest,
  EXTERNAL_SCAN_POLICY,
  RULES_DIGEST,
  ScanFailure,
  type ExternalScanResult
} from '@keeco/imports/scanning';
import { externalInventoryDigest, snapshotInventory } from '@keeco/imports/scanning';
import type { ExternalContentScanner } from '@keeco/imports/scanning';
import {
  ExternalPublicationArtifacts,
  type ExternalArtifactCipher
} from './external-publication-artifacts.js';
import { ExternalPublicationSource, externalIntakeProof } from './external-publication-source.js';
import type { ExternalPublicationStore } from './external-publication-store.js';
import {
  EXTERNAL_SCAN_RENEW_MS,
  type ExternalPublicationActor,
  type ExternalPublicationInput,
  type ExternalPublicationJob,
  type ExternalPublicationStatus,
  type ExternalIntakeDefinition,
  type ExternalComponentIntent
} from './external-publication-types.js';

export interface ExternalPublicationOptions {
  cipher?: ExternalArtifactCipher;
  /** Server-derived nonsecret proof, never a caller body/report. Current rights must be reread. */
  authorize?: (owner: AppStoreOwner, proof: unknown) => Promise<boolean>;
  now?: () => Date;
}
const failure = (error: unknown): string =>
  error instanceof AppStoreError
    ? error.code
    : error instanceof ScanFailure
      ? error.reason
      : 'external-publication-unavailable';

/** Cordis-owned producer workflow. Durable state, not the timer/promises, is authoritative. */
export class ExternalPublicationService {
  readonly source: ExternalPublicationSource;
  private readonly bytes: ExternalPublicationArtifacts;
  private disposed = false;
  private started = false;
  private wakeRequested = false;
  private idleDelayMs = 1000;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<boolean> | undefined;
  private controller: AbortController | undefined;
  private activeJob: string | undefined;
  private cleanupAfter = '';
  private recoveryAfter = '';
  private recoveryThrough: string | null = null;
  private lastRecoverWorked = false;
  private readonly uploads = new Set<Promise<unknown>>();
  constructor(
    private readonly catalog: AppStoreCatalog,
    readonly store: ExternalPublicationStore,
    artifacts: ArtifactService,
    private readonly scanner: ExternalContentScanner | undefined,
    private readonly options: ExternalPublicationOptions = {}
  ) {
    this.bytes = new ExternalPublicationArtifacts(store, artifacts, options.cipher);
    this.source = new ExternalPublicationSource(catalog, store, this.bytes, options.now);
  }
  private live() {
    if (this.disposed) throw new AppStoreError('app_store_unavailable');
  }
  submit(
    actor: ExternalPublicationActor,
    input: ExternalPublicationInput,
    authorityProof: unknown = null
  ): Promise<ExternalPublicationStatus> {
    this.live();
    // Snapshot all bytes and presentation before the first await or authorization callback.
    let files;
    let components;
    try {
      files = snapshotInventory(input.files);
      components = input.components.map((c) => appStoreExternalComponentSchema.parse(c));
      appStoreOwnerSchema.parse(actor.owner);
      appStoreOwnerSchema.parse(actor.uploader);
    } catch {
      throw new AppStoreError('app_store_invalid');
    }
    const snapshot = { ...input, files, components };
    const captured = structuredClone(actor),
      proof = structuredClone(authorityProof);
    const promise = this.accept(captured, snapshot, proof);
    this.uploads.add(promise);
    void promise.finally(() => this.uploads.delete(promise)).catch(() => {});
    return promise;
  }
  private async accept(
    actor: ExternalPublicationActor,
    input: ExternalPublicationInput,
    proof: unknown
  ): Promise<ExternalPublicationStatus> {
    if (
      actor.uploader.kind === 'enterprise' ||
      !actor.scope.tenantId ||
      !actor.scope.userId ||
      (!sameOwner(actor.owner, actor.uploader) && actor.owner.kind !== 'enterprise')
    )
      throw new AppStoreError('app_store_forbidden');
    if (!(await this.options.authorize?.(actor.owner, proof)))
      throw new AppStoreError('app_store_forbidden');
    const key = input.idempotencyKey ?? newEntityId();
    if (!/^[a-zA-Z0-9._:/-]{1,160}$/.test(key)) throw new AppStoreError('app_store_invalid');
    if (input.sourceId && !isEntityId(input.sourceId)) throw new AppStoreError('app_store_invalid');
    const entries = input.files
      .filter((f) => /^skills\/[A-Za-z0-9_.-]+\/SKILL\.md$/.test(f.path))
      .map((f) => f.path)
      .sort();
    const componentPaths = input.components.map((c) => c.entryPath).sort();
    if (
      !entries.length ||
      new Set(componentPaths).size !== componentPaths.length ||
      JSON.stringify(entries) !== JSON.stringify(componentPaths)
    )
      throw new AppStoreError('app_store_invalid');
    const visibility = input.visibility ?? 'owner';
    if (!['owner', 'public'].includes(visibility)) throw new AppStoreError('app_store_invalid');
    const inventoryDigest = externalInventoryDigest(input.files);
    const inputDigest = digest(
      JSON.stringify({
        sourceId: input.sourceId ?? null,
        inventoryDigest,
        visibility,
        components: input.components
      })
    );
    let job = await this.store.byKey(actor.owner, key);
    if (job && job.definition.inputDigest !== inputDigest)
      throw new AppStoreError('app_store_idempotency_conflict');
    if (!job) {
      const sourceId = input.sourceId ?? newEntityId();
      if (input.sourceId && !(await this.store.lineage(actor.owner, input.sourceId)))
        throw new AppStoreError('app_store_not_found');
      const partition = await this.store.partition(actor.owner);
      const components: ExternalComponentIntent[] = [];
      for (const component of input.components) {
        const sourceKey = digest(JSON.stringify([sourceId, component.entryPath]));
        const previous = await this.store.mapping(actor.owner, sourceKey);
        const item = previous ? await this.catalog.getItem(actor.owner, previous.itemId) : null;
        const source = previous?.versionId
          ? await this.catalog.getSource(actor.owner, previous.itemId, previous.versionId)
          : null;
        components.push({
          entryPath: component.entryPath,
          sourceKey,
          item: {
            kind: 'skill',
            name: component.name,
            summary: component.summary,
            publisherName: component.publisherName,
            visibility
          },
          label: component.label,
          publicationHead: item?.head ?? { versionId: null, revision: 0 },
          predecessor: source?.revision ?? null
        });
      }
      const id = newEntityId();
      const definition: ExternalIntakeDefinition = {
        schemaVersion: 1,
        id,
        sourceId,
        ...actor,
        artifactPartitionId: partition,
        inputDigest,
        idempotencyKey: key,
        inventoryDigest,
        sourceEvidenceDigest: '',
        createdAt: new Date().toISOString(),
        files: input.files.map((f) => ({
          path: f.path,
          size: f.content.byteLength,
          digest: `sha256:${digest(f.content)}`,
          uploadKey: `external-file:${id}:${digest(f.path)}`
        })),
        components,
        visibility,
        signature: 'absent'
      };
      definition.sourceEvidenceDigest = externalIntakeProof(definition);
      job = await this.store.create(definition, key, !input.sourceId);
    }
    this.live();
    if (job.state.status !== 'awaiting-upload') return this.status(job);
    const claimed = await this.store.claimUpload(job.definition.id, Date.now(), proof);
    const heartbeat = setInterval(() => {
      void this.store.renew(claimed).catch(() => false);
    }, EXTERNAL_SCAN_RENEW_MS);
    heartbeat.unref();
    try {
      if (!(await this.bytes.retain(claimed, input.files)))
        throw new AppStoreError('app_store_source_drift');
      this.live();
      job = await this.store.advance(claimed, (s) => {
        s.status = 'queued';
        s.leaseUntil = null;
        s.failure = null;
      });
      this.wake();
      await this.bytes.cleanup(job);
      return this.status(job);
    } catch (error) {
      await this.store
        .advance(claimed, (s) => {
          s.failure = failure(error);
          s.leaseUntil = null;
        })
        .catch(() => {});
      await this.bytes
        .cleanup((await this.store.get(claimed.definition.id)) ?? claimed)
        .catch(() => {});
      throw new AppStoreError('app_store_unavailable');
    } finally {
      clearInterval(heartbeat);
    }
  }
  async detail(owner: AppStoreOwner, id: string): Promise<ExternalPublicationStatus> {
    this.live();
    return this.status(await this.store.owned(owner, id));
  }
  async list(
    owner: AppStoreOwner,
    query: Partial<AppStoreExternalPublicationQuery> = {}
  ): Promise<ExternalPublicationStatus[]> {
    this.live();
    return Promise.all((await this.store.list(owner, query)).map((j) => this.status(j)));
  }
  private async status(job: ExternalPublicationJob): Promise<ExternalPublicationStatus> {
    const components = await this.source.components(job);
    const published = components.filter((c) => c.status === 'published').length;
    return {
      id: job.definition.id,
      idempotencyKey: job.definition.idempotencyKey,
      sourceId: job.definition.sourceId,
      owner: job.definition.owner,
      visibility: job.definition.visibility,
      status: job.state.status,
      publicationStatus:
        published === components.length ? 'published' : published ? 'partial' : 'none',
      mode: job.state.mode,
      revokedAt: job.revokedAt,
      failure: job.state.failure,
      retainedFiles: (await this.store.files(job.definition.id)).length,
      totalFiles: job.definition.files.length,
      components,
      provenance: {
        source: 'external-upload-v1',
        signature: 'absent',
        verified: 'received-from-authenticated-uploader'
      },
      scan: (await this.store.scan(job))?.result ?? null
    };
  }
  async control(
    owner: AppStoreOwner,
    id: string,
    action: 'retry' | 'cancel' | 'rescan' | 'revoke',
    proof: unknown = null
  ): Promise<ExternalPublicationStatus> {
    this.live();
    const current = await this.store.owned(owner, id);
    if (!(await this.options.authorize?.(owner, proof)))
      throw new AppStoreError('app_store_forbidden');
    if (action === 'retry' && current.state.status === 'published') return this.status(current);
    const job = await this.store.change(
      id,
      (j) => {
        if (j.revokedAt) throw new AppStoreError('app_store_source_drift');
        if (action === 'revoke') {
          j.revokedAt = new Date().toISOString();
          j.state.status = 'cancelled';
          j.state.generation++;
          j.state.leaseUntil = null;
          return;
        }
        if (action === 'cancel') {
          if (j.state.status === 'published') throw new AppStoreError('app_store_operation_stale');
          j.state.status = 'cancelled';
          j.state.generation++;
          j.state.leaseUntil = null;
          return;
        }
        if (['queued', 'scanning', 'publishing'].includes(j.state.status))
          throw new AppStoreError('app_store_operation_pending');
        if (action === 'retry' && j.state.status === 'published') return;
        if (j.state.status === 'awaiting-upload')
          throw new AppStoreError('app_store_operation_pending');
        j.state.mode = action === 'rescan' ? 'rescan' : 'publish';
        j.state.status = 'queued';
        j.state.generation++;
        j.state.leaseUntil = null;
        j.state.failure = null;
      },
      action === 'retry' || action === 'rescan' ? structuredClone(proof) : undefined
    );
    if (this.activeJob === id && ['cancel', 'revoke'].includes(action)) this.controller?.abort();
    if (action === 'retry' || action === 'rescan') this.wake();
    await this.bytes.cleanup(job);
    return this.status(job);
  }
  private sweepHasProgress = false;
  private loopRunning = false;
  start(): void {
    this.live();
    if (this.started) return;
    this.started = true;
    this.idleDelayMs = 1000;
    this.tickLoop();
  }
  private wake(): void {
    if (this.disposed || !this.started) return;
    this.idleDelayMs = 1000;
    if (this.active || this.loopRunning) {
      this.wakeRequested = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.tickLoop();
  }
  private scheduleTick(delayMs: number): void {
    if (this.disposed || !this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tickLoop(), delayMs);
    this.timer.unref();
  }
  private tickLoop(): void {
    if (this.disposed || !this.started || this.loopRunning) return;
    this.loopRunning = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    let worked = false;
    let failed = false;
    void this.runOnce()
      .then((didWork) => {
        worked = didWork;
      })
      .catch(() => {
        failed = true;
      })
      .finally(() => {
        this.loopRunning = false;
        if (this.disposed || !this.started) return;
        if (this.wakeRequested) {
          this.wakeRequested = false;
          this.idleDelayMs = 1000;
          this.tickLoop();
          return;
        }
        const sweepIncomplete = this.recoveryAfter !== '' || this.cleanupAfter !== '';
        const shouldContinueQuickly =
          worked || (sweepIncomplete && (this.lastRecoverWorked || this.sweepHasProgress));
        if (shouldContinueQuickly && !failed) {
          this.idleDelayMs = 1000;
          this.scheduleTick(1000);
        } else {
          const next = this.idleDelayMs;
          this.idleDelayMs = Math.min(30_000, this.idleDelayMs * 2);
          this.scheduleTick(next);
        }
      });
  }
  runOnce(): Promise<boolean> {
    this.live();
    if (this.active) return this.active;
    const active = this.work().finally(() => {
      if (this.active === active) this.active = undefined;
      this.controller = undefined;
      this.activeJob = undefined;
      if (!this.loopRunning && this.wakeRequested && this.started && !this.disposed) {
        this.wakeRequested = false;
        this.idleDelayMs = 1000;
        this.tickLoop();
      }
    });
    this.active = active;
    return active;
  }
  private async recover(): Promise<boolean> {
    let didWork = false;
    if (this.recoveryAfter === '' && this.cleanupAfter === '') {
      this.sweepHasProgress = false;
    }
    // A finite high-water sweep reaches later retained jobs despite abandoned/live
    // uploads, then wraps to revisit expired leases even while new jobs arrive.
    // These cursors schedule visits only; restart safely begins a new sweep.
    this.recoveryThrough ??= await this.store.awaitingHighWater();
    const awaiting = this.recoveryThrough
      ? await this.store.awaiting(this.recoveryAfter, this.recoveryThrough)
      : [];
    for (const job of awaiting) {
      if (job.state.failure || (job.state.leaseUntil ?? 0) > Date.now()) continue;
      let claimed: ExternalPublicationJob;
      try {
        claimed = await this.store.claimUpload(job.definition.id);
      } catch {
        continue;
      }
      try {
        const complete = await this.bytes.retain(claimed);
        await this.store.advance(claimed, (s) => {
          s.status = complete ? 'queued' : 'awaiting-upload';
          s.failure = complete ? null : 'upload-input-required';
          s.leaseUntil = null;
        });
        didWork = true;
      } catch (error) {
        await this.store
          .advance(claimed, (s) => {
            s.failure = failure(error);
            s.leaseUntil = null;
          })
          .catch(() => {});
      }
    }
    if (awaiting.length === 100) this.recoveryAfter = awaiting.at(-1)!.definition.id;
    else {
      this.recoveryAfter = '';
      this.recoveryThrough = null;
    }
    const cleanup = await this.store.cleanupCandidates(this.cleanupAfter);
    for (const job of cleanup) {
      if (await this.bytes.cleanup(job)) didWork = true;
    }
    this.cleanupAfter = cleanup.length === 100 ? cleanup.at(-1)!.definition.id : '';
    if (didWork) this.sweepHasProgress = true;
    return didWork;
  }
  private async work(): Promise<boolean> {
    this.lastRecoverWorked = await this.recover();
    if (this.disposed) return false;
    const job = await this.store.claim();
    if (!job) return false;
    const controller = new AbortController();
    this.controller = controller;
    this.activeJob = job.definition.id;
    const heartbeat = setInterval(() => {
      void this.store.renew(job).then((ok) => {
        if (!ok) controller.abort();
      });
    }, EXTERNAL_SCAN_RENEW_MS);
    heartbeat.unref();
    try {
      const files = await this.bytes.read(job);
      if (
        externalIntakeProof(job.definition) !== job.definition.sourceEvidenceDigest ||
        externalInventoryDigest(files) !== job.definition.inventoryDigest
      )
        throw new AppStoreError('app_store_source_drift');
      for (const component of job.definition.components) {
        try {
          const result = await this.source.reserve(job, component);
          await this.store.advance(job, (s) => {
            const c = s.components.find((c) => c.entryPath === component.entryPath)!;
            c.itemId = result.item.id;
            c.versionId = result.version.id;
          });
        } catch (error) {
          await this.store.advance(job, (s) => {
            const c = s.components.find((c) => c.entryPath === component.entryPath)!;
            if (c.status !== 'published') {
              c.status = 'blocked';
              c.failure = failure(error);
            }
          });
        }
      }
      const bindings = await this.source.bindings(job);
      const result = this.scanner
        ? await this.scanner.scan(
            {
              files,
              expectedInventoryDigest: job.definition.inventoryDigest,
              sourceEvidenceDigest: job.definition.sourceEvidenceDigest
            },
            controller.signal
          )
        : this.unavailable();
      if (controller.signal.aborted || this.disposed)
        throw new AppStoreError('app_store_operation_stale');
      await this.store.receipt(job, {
        attemptId: job.state.attemptId!,
        jobId: job.definition.id,
        result,
        bindings,
        sourceVerification: 'received-from-authenticated-uploader'
      });
      if (result.status !== 'passed') {
        await this.store.advance(job, (s) => {
          s.status = 'blocked';
          s.failure = result.reason;
          s.leaseUntil = null;
        });
        return true;
      }
      await this.store.advance(job, (s) => {
        s.status = 'publishing';
      });
      if (job.state.mode === 'publish') {
        if (
          !(await this.options.authorize?.(
            job.definition.owner,
            await this.store.authorization(job.definition.id)
          ))
        ) {
          await this.store.advance(job, (s) => {
            s.status = 'awaiting-authorization';
            s.failure = 'publication-authorization-required';
            s.leaseUntil = null;
          });
          return true;
        }
        for (const component of job.definition.components) {
          if (this.disposed || controller.signal.aborted)
            throw new AppStoreError('app_store_operation_stale');
          // Recheck current authority for each partial component, never borrow the uploader's old cookie.
          if (
            !(await this.options.authorize?.(
              job.definition.owner,
              await this.store.authorization(job.definition.id)
            ))
          ) {
            await this.store.advance(job, (s) => {
              s.status = 'awaiting-authorization';
              s.failure = 'publication-authorization-required';
              s.leaseUntil = null;
            });
            return true;
          }
          try {
            const result = await this.source.publish(
              job,
              component,
              async () =>
                (await this.options.authorize?.(
                  job.definition.owner,
                  await this.store.authorization(job.definition.id)
                )) === true
            );
            await this.store.advance(job, (s) => {
              const c = s.components.find((c) => c.entryPath === component.entryPath)!;
              c.itemId = result.itemId;
              c.versionId = result.versionId;
              c.status = 'published';
              c.failure = null;
              c.receipt = { admissionId: result.admissionId, headRevision: result.headRevision };
            });
          } catch (error) {
            if (error instanceof AppStoreError && error.code === 'app_store_forbidden') {
              await this.store.advance(job, (s) => {
                s.status = 'awaiting-authorization';
                s.failure = 'publication-authorization-required';
                s.leaseUntil = null;
              });
              return true;
            }
            await this.store.advance(job, (s) => {
              const c = s.components.find((c) => c.entryPath === component.entryPath)!;
              if (c.status !== 'published') {
                c.status = 'blocked';
                c.failure = failure(error);
              }
            });
          }
        }
      }
      const components = await this.source.components(
        await this.store.owned(job.definition.owner, job.definition.id)
      );
      await this.store.advance(job, (s) => {
        s.components = components;
        const n = s.components.filter((c) => c.status === 'published').length;
        s.status = n === s.components.length ? 'published' : n ? 'partial' : 'blocked';
        s.leaseUntil = null;
      });
    } catch (error) {
      if (!this.disposed)
        await this.store
          .advance(job, (s) => {
            s.status = 'blocked';
            s.failure = failure(error);
            s.leaseUntil = null;
          })
          .catch(() => {});
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }
  private unavailable(): ExternalScanResult {
    return {
      status: 'unavailable',
      reason: 'scanner-unconfigured',
      completedAt: new Date().toISOString(),
      inventoryDigest: null,
      contentDigest: null,
      policy: EXTERNAL_SCAN_POLICY,
      rulesDigest: RULES_DIGEST,
      sourceEvidenceDigest: null,
      engines: [],
      findings: [],
      checks: {
        inventory: { status: 'not-run', files: [] },
        secrets: { status: 'not-run', files: [] },
        instructions: { status: 'not-run', files: [] },
        dependencies: { status: 'not-run', files: [] },
        source: { status: 'external-required', files: [] }
      }
    };
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.source.dispose();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.controller?.abort();
    if (this.activeJob)
      await this.store
        .change(this.activeJob, (job) => {
          if (['scanning', 'publishing'].includes(job.state.status)) {
            job.state.generation++;
            job.state.status = 'queued';
            job.state.leaseUntil = null;
          }
        })
        .catch(() => {});
    await this.scanner?.dispose();
    await Promise.allSettled([...this.uploads]);
    await this.active;
  }
}
