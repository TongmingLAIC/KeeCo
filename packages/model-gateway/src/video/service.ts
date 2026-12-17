import { createHash } from 'node:crypto';
import {
  adapterAuthentication,
  modelApiKeyHeaders
} from '@keeco/contracts/model-service-interfaces';
import { normalizedProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import { newEntityId } from '@keeco/ids';
import { resolvePricingAt } from '@keeco/usage';
import {
  validateVideoInput,
  prepareVideoSubmit,
  videoTaskPath,
  videoHeaders,
  videoCanCancel,
  parseVideoAcceptance,
  parseVideoObservation,
  computePollRetryDelayMs,
  parseRetryAfterMs,
  type NativeReceipt,
  type VideoObservation
} from '@keeco/model-adapters';
import { resolveNativeBinding, validateNativeBinding } from '../native-binding.js';
import {
  NativeRouteScheduler,
  nativeRouteCandidates,
  readProtocolRouteGraph
} from '../protocol-routing.js';
import { readModelContentPolicy, checkModelContent } from '../model-content-policy.js';
import { syncModelServicePolicy } from '../model-service-policy.js';
import { createModelProviderFetch } from '../provider-transport.js';
import type { NativeModelCallDeps } from '../operations.js';
import { currentProviderOrFail, type ModelPrincipal } from '../resolver.js';
import { videoAdapter } from './adapter.js';
import { versionedVideoPath } from './provider-path.js';
import {
  supportsVideoCancellation,
  VideoJobError,
  videoJobView,
  type VideoJob,
  type VideoJobStore
} from './types.js';

type Lifecycle = Awaited<ReturnType<NonNullable<NativeModelCallDeps['onStart']>>>;
type CurrentObservation = VideoObservation & { fileId?: string };
export interface VideoActor extends ModelPrincipal {
  gatewayKeyId?: string;
  remoteAddress?: string | null;
}
export interface VideoArtifacts {
  openReader(
    tenantId: string,
    id: string,
    context?: { signal?: AbortSignal }
  ): Promise<{
    record: { mediaType: string; sizeBytes: number };
    reader: { next(): Promise<IteratorResult<Uint8Array>>; close(): Promise<void> };
  }>;

  put(input: {
    tenantId: string;
    createdBy: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    idempotencyKey: string;
  }): Promise<{
    record: {
      id: string;
      tenantId: string;
      createdBy: string;
      name: string;
      mediaType: string;
      digest?: string | null;
      blobKey?: string | null;
    };
  }>;
}
export interface VideoGatewayOptions extends Omit<NativeModelCallDeps, 'onStart'> {
  jobs: VideoJobStore;
  artifacts: VideoArtifacts;
  lifecycle(job: VideoJob, settling: boolean): Promise<Lifecycle>;
  /** Revalidate persisted gateway key identity/scopes; plaintext bearer tokens are never stored. */
  authorizeDeferred?: (job: VideoJob) => Promise<void>;
  now?: () => number;
  onError?: (code: string) => void;
}
const LEASE_MS = 600_000;
const MAX_RESULT_BYTES = 256 * 1024 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
function fail(code: string, status = 409): never {
  throw new VideoJobError(code, status);
}

export class VideoGateway {
  private readonly scheduler = new NativeRouteScheduler();
  private readonly now: () => number;
  private readonly fetchProvider: typeof fetch;
  private readonly fetchPublic: typeof fetch;
  private readonly wakeListeners = new Set<() => void>();
  constructor(private readonly deps: VideoGatewayOptions) {
    this.now = deps.now ?? Date.now;
    this.fetchProvider =
      deps.fetchImpl ??
      createModelProviderFetch({
        allowPrivate: deps.policy.personalModelOrigin === 'local-personal'
      });
    this.fetchPublic = deps.fetchMedia ?? createModelProviderFetch({ allowPrivate: false });
  }
  onWake(listener: () => void): () => void {
    this.wakeListeners.add(listener);
    return () => {
      this.wakeListeners.delete(listener);
    };
  }
  private notifyWake(): void {
    for (const listener of [...this.wakeListeners]) {
      try {
        listener();
      } catch {
        /* listener isolation */
      }
    }
  }
  async create(actor: VideoActor, raw: Record<string, unknown>, key: string) {
    if (!/^[\x21-\x7e]{1,128}$/.test(key)) fail('video_idempotency_key_required', 400);
    const input = validateVideoInput(raw);
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const existing = await this.deps.jobs.find(actor, key);
    if (existing) {
      if (existing.inputDigest !== digest || existing.gatewayKeyId !== actor.gatewayKeyId)
        fail('video_idempotency_conflict');
      await this.authorize(actor, existing);
      if (
        (!['succeeded', 'failed', 'cancelled', 'outcome_unknown'].includes(existing.state) ||
          existing.delivery === 'pending') &&
        existing.nextPollAt !== null &&
        existing.nextPollAt <= this.now() &&
        existing.leaseUntil <= this.now()
      ) {
        this.notifyWake();
      }
      return videoJobView(existing);
    }
    const selected = await resolveNativeBinding(
      this.deps.store,
      this.deps.policy,
      actor,
      input.model,
      'video.generations'
    );
    const graphs = this.graphs();
    const graph = await readProtocolRouteGraph(graphs, selected);
    const candidates = await nativeRouteCandidates(
      this.deps.store,
      selected,
      { protocol: 'video.generations', body: { ...input } },
      graph
    );
    const selectedRoute = this.scheduler.order(candidates, graph)[0];
    if (!selectedRoute) fail('model_route_unavailable', 503);
    if (selectedRoute.route.protocol === 'video.generations')
      await syncModelServicePolicy(this.deps.store, selectedRoute.provider.tenantId, true);
    const adapter = videoAdapter(selectedRoute);
    if (!adapter)
      prepareVideoSubmit(selectedRoute.route.protocol, selectedRoute.route.upstreamModelId, input);
    await this.contentAllowed(selectedRoute.model.tenantId, input);
    // No secret envelope in task rows. Route and admitted price are immutable for recovery.
    const binding = {
      ...selectedRoute,
      provider: { ...selectedRoute.provider, credentialRef: '' },
      model: {
        ...selectedRoute.model,
        pricing: resolvePricingAt(selectedRoute.model.pricing, new Date(this.now()))
      }
    } as VideoJob['binding'];
    const time = new Date(this.now()).toISOString();
    const row: VideoJob = {
      id: newEntityId(),
      principal: {
        tenantId: actor.tenantId,
        userId: actor.userId,
        ...(actor.serviceAccountId ? { serviceAccountId: actor.serviceAccountId } : {}),
        ...(actor.accountAuthentication
          ? { accountAuthentication: actor.accountAuthentication }
          : {})
      },
      ...(actor.gatewayKeyId
        ? { gatewayKeyId: actor.gatewayKeyId, remoteAddress: actor.remoteAddress ?? null }
        : {}),
      idempotencyKey: key,
      inputDigest: digest,
      input,
      binding,
      graphSnapshot: JSON.stringify(graph),
      eventId: newEntityId(),
      reservationId: newEntityId(),
      state: 'queued',
      delivery: 'pending',
      ...(input.returnLastFrame ? { lastFrameDelivery: 'pending' as const } : {}),
      billing: 'pending',
      cancelRequested: false,
      upstreamCanCancel: adapter?.canCancel ?? videoCanCancel(selectedRoute.route.protocol),
      errorCode: null,
      pollFailures: 0,
      version: 0,
      createdAt: time,
      updatedAt: time,
      nextPollAt: this.now(),
      leaseToken: null,
      leaseUntil: 0
    };
    const saved = await this.deps.jobs.create(row);
    if (saved.inputDigest !== digest || saved.gatewayKeyId !== actor.gatewayKeyId)
      fail('video_idempotency_conflict');
    this.notifyWake();
    return videoJobView(saved);
  }
  async content(
    actor: VideoActor,
    id: string,
    signal?: AbortSignal,
    kind: 'video' | 'last-frame' = 'video'
  ) {
    const job = await this.owned(actor, id);
    const artifactId = kind === 'last-frame' ? job.lastFrameArtifactId : job.artifactId;
    if (!artifactId) fail('video_result_not_ready');
    await this.contentAllowed(job.binding.model.tenantId, {});
    return this.deps.artifacts.openReader(actor.tenantId, artifactId, signal ? { signal } : {});
  }
  async get(actor: VideoActor, id: string) {
    return videoJobView(await this.owned(actor, id));
  }
  async list(actor: VideoActor, model?: string) {
    const rows = await this.deps.jobs.list(actor, model);
    const visible = [];
    for (const row of rows) {
      try {
        await this.authorize(actor, row);
        visible.push(videoJobView(row));
      } catch (error) {
        if (!(error instanceof VideoJobError) || error.httpStatus !== 403) throw error;
      }
    }
    return visible;
  }
  async cancel(actor: VideoActor, id: string) {
    const job = await this.owned(actor, id);
    if (!['queued', 'admitting', 'submitting', 'running'].includes(job.state))
      return videoJobView(job);
    if (['submitting', 'running'].includes(job.state) && !supportsVideoCancellation(job))
      fail('video_cancel_unsupported', 422);
    await this.deps.jobs.cancel(id, actor, this.now());
    this.notifyWake();
    return this.get(actor, id);
  }
  private async owned(actor: VideoActor, id: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
      fail('video_not_found', 404);
    const job = await this.deps.jobs.get(id);
    if (!job || job.principal.tenantId !== actor.tenantId || job.principal.userId !== actor.userId)
      fail('video_not_found', 404);
    await this.authorize(actor, job);
    return job;
  }
  private async authorize(actor: VideoActor, job: VideoJob) {
    if (job.binding.model.id) {
      const model = await this.deps.store.getModel(
        job.binding.model.tenantId,
        job.binding.model.id
      );
      if (!model || !(await this.deps.policy.canUse(actor, model)))
        fail('model_not_authorized', 403);
    } else {
      const provider = await this.deps.store.getProvider(
        job.binding.provider.tenantId,
        job.binding.provider.id
      );
      const subjects = (await this.deps.policy.subjects?.(actor)) ?? [actor];
      if (
        !provider?.ownerUserId ||
        !subjects.some((p) => p.tenantId === provider.tenantId && p.userId === provider.ownerUserId)
      )
        fail('model_not_authorized', 403);
    }
  }
  private graphs() {
    return (
      this.deps.graphs ??
      (this.deps.store.getProtocolRouteGraph
        ? {
            get: (tenantId: string, id: string) =>
              this.deps.store.getProtocolRouteGraph!(tenantId, id)
          }
        : undefined)
    );
  }
  private async contentAllowed(tenantId: string, body: unknown) {
    const policy = await readModelContentPolicy(this.deps.store, tenantId);
    if (policy.dlpEnabled) fail('model_dlp_transport_unsupported', 403);
    checkModelContent(policy, body, 'input');
  }
  private async validateSubmission(job: VideoJob) {
    if (job.gatewayKeyId && !this.deps.authorizeDeferred)
      fail('video_key_authority_unavailable', 503);
    await this.deps.authorizeDeferred?.(job);
    await this.contentAllowed(job.binding.model.tenantId, job.input);
    const graph = await readProtocolRouteGraph(this.graphs(), job.binding);
    if (JSON.stringify(graph) !== job.graphSnapshot) fail('model_revision_drift');
    await validateNativeBinding(
      this.deps.store,
      this.deps.policy,
      job.principal,
      job.binding,
      graph?.routing?.requiredTags
    );
    await this.assertLease(job);
  }
  private async assertLease(job: VideoJob) {
    const current = await this.deps.jobs.get(job.id);
    if (!current || current.leaseToken !== job.leaseToken || current.leaseUntil <= this.now())
      fail('video_lease_lost');
    job.cancelRequested = current.cancelRequested;
  }
  private async save(job: VideoJob, release = false) {
    job.updatedAt = new Date(this.now()).toISOString();
    if (release) job.leaseUntil = 0;
    if (!(await this.deps.jobs.save(job, this.now()))) fail('video_lease_lost');
  }
  private async connection(job: VideoJob) {
    const { provider: saved, route } = job.binding;
    const read = (id: string) => this.deps.store.getProvider(saved.tenantId, id);
    if (route.protocol === 'video.generations') {
      await syncModelServicePolicy(this.deps.store, saved.tenantId, true);
      const provider = await currentProviderOrFail(read, job.binding);
      await this.assertLease(job);
      return { provider, adapter: videoAdapter(job.binding) };
    }
    await this.assertLease(job);
    const provider = await read(saved.id);
    // Recovery may poll an accepted task after model grants change, but never sends a credential to a changed endpoint/owner.
    if (
      !provider ||
      provider.status !== 'active' ||
      provider.baseUrl !== saved.baseUrl ||
      provider.tenantId !== saved.tenantId ||
      provider.ownerUserId !== saved.ownerUserId
    )
      fail('video_provider_unavailable', 503);
    return { provider, adapter: undefined };
  }
  private async providerRequest(
    job: VideoJob,
    operation:
      | 'status'
      | 'cancel'
      | 'content'
      | 'file'
      | { path: string; body: Record<string, unknown>; markSent(): void },
    fileId?: string
  ) {
    const { provider, adapter } = await this.connection(job);
    const protocol = job.binding.route.protocol;
    const submit = typeof operation === 'object';
    if (submit && job.cancelRequested) fail('video_cancelled');
    const wire = submit
      ? operation
      : adapter
        ? adapter.taskRequest(operation, fileId ?? job.upstreamTaskId!)
        : {
            path:
              videoTaskPath(protocol, job.upstreamTaskId!) +
              (operation === 'content' ? '/content' : '')
          };
    const { path } = wire;
    const body = 'body' in wire ? wire.body : undefined;
    const base = new URL(provider.baseUrl);
    if (base.search || base.hash || base.username || base.password)
      fail('video_provider_invalid', 400);
    if (!adapter) base.pathname = versionedVideoPath(base.pathname, path);
    const url = adapter ? new URL(normalizedProviderEndpoint(provider.baseUrl)! + path) : base;
    if ('query' in wire && wire.query) url.search = new URLSearchParams(wire.query).toString();
    const fetchProvider = this.deps.fetchForProvider?.(provider) ?? this.fetchProvider;
    const credential = this.deps.credentials.resolve(provider);
    const init: RequestInit = {
      method: body ? 'POST' : operation === 'cancel' ? 'DELETE' : 'GET',
      ...(body && { body: JSON.stringify(body) }),
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
      headers: {
        ...(adapter
          ? modelApiKeyHeaders(adapterAuthentication(adapter.authentication), credential)
          : { Authorization: `Bearer ${credential}`, ...videoHeaders(protocol) }),
        ...(submit && adapter?.headers),
        ...(body ? { 'content-type': 'application/json' } : {})
      }
    };
    if (submit) operation.markSent();
    return fetchProvider(url, init);
  }
  private async observation(
    job: VideoJob,
    operation: 'create' | 'status' | 'cancel',
    response: Response
  ) {
    const body = await this.json(response);
    const protocol = job.binding.route.protocol;
    if (protocol === 'video.generations') {
      const { adapter } = await this.connection(job);
      return adapter!.observe(operation, job.upstreamTaskId, response.status, body);
    }
    return operation === 'create'
      ? parseVideoAcceptance(protocol, body)
      : parseVideoObservation(protocol, body, job.upstreamTaskId);
  }
  private async json(response: Response) {
    if (!response.body) fail('video_invalid_response', 502);
    const reader = response.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 1024 * 1024) fail('video_response_too_large', 502);
        chunks.push(part.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async storeOutput(job: VideoJob, response: Response, kind: 'video' | 'last-frame') {
    const frame = kind === 'last-frame';
    const maxBytes = frame ? MAX_FRAME_BYTES : MAX_RESULT_BYTES;
    try {
      const body = response.body;
      if (!response.ok || !body || Number(response.headers.get('content-length')) > maxBytes)
        fail('video_delivery_retry', 502);
      const mime = (response.headers.get('content-type') ?? '').split(';')[0]!;
      const extensions: Readonly<Record<string, string>> = frame
        ? { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
        : {
            'video/mp4': 'mp4',
            'video/webm': 'webm',
            'video/quicktime': 'mp4',
            'application/octet-stream': 'mp4'
          };
      if (!Object.hasOwn(extensions, mime)) fail('video_result_type_invalid', 502);
      const extension = extensions[mime]!;
      const stream = async function* () {
        const reader = body.getReader();
        let bytes = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.length;
            if (bytes > maxBytes) fail('video_result_too_large', 502);
            yield chunk.value;
          }
          if (!bytes) fail('video_result_empty', 502);
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      };
      const mediaType = mime === 'application/octet-stream' ? 'video/mp4' : mime;
      const name = `video-${job.id}${frame ? '-last-frame' : ''}.${extension}`;
      const { record } = await this.deps.artifacts.put({
        tenantId: job.principal.tenantId,
        createdBy: job.principal.userId,
        name,
        mediaType,
        content: stream(),
        idempotencyKey: `model-${kind}:${job.id}:${job.reservationId}`
      });
      if (
        record.tenantId !== job.principal.tenantId ||
        record.createdBy !== job.principal.userId ||
        record.name !== name ||
        record.mediaType !== mediaType
      )
        fail('video_artifact_owner_mismatch');
      return record;
    } finally {
      if (!response.body?.locked) await response.body?.cancel().catch(() => {});
    }
  }
  private finish(
    job: VideoJob,
    state: NonNullable<VideoJob['terminalState']>,
    receipt: NativeReceipt
  ) {
    // The digest preserves retry identity; media/prompt bytes are needed only before submission.
    job.input = {
      model: job.input.model,
      prompt: '',
      seconds: job.input.seconds,
      size: job.input.size
    };
    job.state = 'settling';
    job.terminalState = state;
    job.receipt = receipt;
    job.nextPollAt = this.now();
    if (state !== 'succeeded') {
      job.delivery = 'unavailable';
      if (job.lastFrameDelivery) job.lastFrameDelivery = 'unavailable';
    }
  }
  private observe(job: VideoJob, observation: CurrentObservation) {
    job.input = {
      model: job.input.model,
      prompt: '',
      seconds: job.input.seconds,
      size: job.input.size
    };
    job.upstreamTaskId = observation.taskId;
    const { lastFrameUrl: _lastFrameUrl, fileId: _fileId, ...snapshot } = observation;
    job.observation = snapshot;
    if (observation.downloadTtlMs !== undefined) {
      job.observation.result = { kind: 'provider-lookup' };
      job.deliveryDeadline = this.now() + observation.downloadTtlMs;
    }
    job.errorCode = null;
    job.pollFailures = 0;
    if (observation.state === 'running') {
      job.state = 'running';
      job.nextPollAt = this.now() + 5000;
    } else
      this.finish(job, observation.state, {
        status: observation.state,
        statusCode: 200,
        receivedBytes: 0,
        dispatched: true,
        upstreamRequestId: observation.taskId,
        ...(observation.usage ? { usage: observation.usage } : {}),
        ...(observation.measurements ? { measurements: observation.measurements } : {})
      });
  }
  async nextPollDelayMs(scope: 'all' | 'future' = 'all'): Promise<number | null> {
    const now = this.now();
    const dueAt = await this.deps.jobs.nextPollAt?.(now, scope === 'future' ? now : undefined);
    if (dueAt == null) return null;
    const remaining = dueAt - this.now();
    return remaining > 0 ? remaining : 0;
  }
  /** One bounded pass; every network boundary is preceded by a durable state and fenced lease. */
  async tick(limit = 4): Promise<number> {
    let processed = 0;
    for (; processed < Math.min(16, Math.max(1, limit)); processed++) {
      const job = await this.deps.jobs.claim(this.now(), LEASE_MS);
      if (!job) break;
      try {
        await this.process(job);
      } catch (error) {
        if (error instanceof VideoJobError && error.code === 'video_lease_lost') continue;
        this.deps.onError?.('video_recovery_retry');
        job.errorCode = 'video_recovery_retry';
        job.nextPollAt = this.now() + 30_000;
        await this.save(job, true).catch(() => {});
      }
    }
    return processed;
  }
  private cancelBeforeDispatch(job: VideoJob) {
    this.finish(job, 'cancelled', {
      status: 'cancelled',
      statusCode: 200,
      receivedBytes: 0,
      dispatched: false
    });
  }
  private async process(job: VideoJob) {
    let latestObservation: CurrentObservation | undefined;
    if (['queued', 'admitting'].includes(job.state) && job.cancelRequested) {
      this.cancelBeforeDispatch(job);
      await this.save(job);
    }
    if (job.state === 'running' && this.now() - Date.parse(job.createdAt) > 72 * 60 * 60 * 1000) {
      this.finish(job, 'outcome_unknown', {
        status: 'failed',
        statusCode: 504,
        receivedBytes: 0,
        dispatched: true,
        upstreamRequestId: job.upstreamTaskId!,
        errorCode: 'video_poll_expired'
      });
      job.errorCode = 'video_poll_expired';
      await this.save(job);
    }

    if (job.state === 'submitting') {
      // A crash after send cannot prove whether the provider accepted. Never submit the prompt again.
      this.finish(job, 'outcome_unknown', {
        status: 'failed',
        statusCode: 502,
        receivedBytes: 0,
        dispatched: true,
        errorCode: 'video_submission_unknown'
      });
      job.errorCode = 'video_submission_unknown';
      await this.save(job);
    }
    if (job.state === 'queued' || job.state === 'admitting') {
      job.state = 'admitting';
      await this.save(job);
      let sent = false;
      try {
        await this.validateSubmission(job);
        const lifecycle = await this.deps.lifecycle(job, false);
        await lifecycle.beforeDispatch?.();
        await this.validateSubmission(job);
        if (job.cancelRequested) this.cancelBeforeDispatch(job);
        else {
          const { route } = job.binding;
          const wire =
            route.protocol === 'video.generations'
              ? await (await this.connection(job)).adapter!.submit(job.input)
              : prepareVideoSubmit(route.protocol, route.upstreamModelId, job.input);
          job.state = 'submitting';
          await this.save(job);
          await lifecycle.beforeSend?.();
          await this.validateSubmission(job);
          if (job.cancelRequested) this.cancelBeforeDispatch(job);
          else {
            const response = await this.providerRequest(job, {
              ...wire,
              markSent: () => {
                sent = true;
              }
            });
            if (!response.ok) {
              await response.body?.cancel();
              fail('video_submit_rejected', 502);
            }
            latestObservation = await this.observation(job, 'create', response);
            this.observe(job, latestObservation);
          }
        }
      } catch (error) {
        if (error instanceof VideoJobError && error.code === 'video_lease_lost') throw error;
        const dispatched =
          sent &&
          !(
            error &&
            typeof error === 'object' &&
            'dispatched' in error &&
            error.dispatched === false
          );
        if (!sent && job.cancelRequested) {
          this.cancelBeforeDispatch(job);
        } else {
          const code = dispatched ? 'video_submission_unknown' : 'video_admission_refused';
          this.finish(job, dispatched ? 'outcome_unknown' : 'failed', {
            status: 'failed',
            statusCode: dispatched ? 502 : 403,
            receivedBytes: 0,
            dispatched,
            errorCode: code
          });
          job.errorCode = code;
        }
      }
      await this.save(job);
      // Persist upstream ID before polling, receipt settlement or delivery.
      if ((job as VideoJob).state === 'running') {
        await this.save(job, true);
        return;
      }
    }
    if (job.state === 'running') {
      try {
        await this.assertLease(job);
        if (job.cancelRequested && !job.cancellationAccepted && supportsVideoCancellation(job)) {
          const response = await this.providerRequest(job, 'cancel');
          if (
            job.binding.route.protocol === 'video.generations' &&
            response.ok &&
            response.status !== 204
          ) {
            if (response.status === 202) {
              await response.body?.cancel();
              job.nextPollAt = this.now() + 5000;
            } else {
              latestObservation = await this.observation(job, 'cancel', response);
              this.observe(job, latestObservation);
            }
            job.cancellationAccepted = true;
          } else {
            await response.body?.cancel();
            if (![204, 404].includes(response.status)) fail('video_cancel_retry', 502);
            this.finish(job, 'cancelled', {
              status: 'cancelled',
              statusCode: 200,
              receivedBytes: 0,
              dispatched: true,
              upstreamRequestId: job.upstreamTaskId!,
              errorCode: 'usage_unavailable'
            });
          }
        } else {
          const response = await this.providerRequest(job, 'status');
          if (!response.ok) {
            const delay = parseRetryAfterMs(response.headers.get('retry-after'), this.now());
            await response.body?.cancel();
            job.nextPollAt =
              this.now() + computePollRetryDelayMs(5000, job.pollFailures + 1, delay);
            fail('video_poll_retry', 502);
          }
          latestObservation = await this.observation(job, 'status', response);
          this.observe(job, latestObservation);
        }
      } catch (error) {
        if (error instanceof VideoJobError && error.code === 'video_lease_lost') throw error;
        job.pollFailures++;
        job.errorCode = job.cancelRequested ? 'video_cancel_retry' : 'video_poll_retry';
        job.nextPollAt = Math.max(
          job.nextPollAt ?? 0,
          this.now() +
            (job.pollFailures > 5 ? 300_000 : computePollRetryDelayMs(5000, job.pollFailures))
        );
      }
      await this.save(job);
    }
    if (job.state === 'settling') {
      const lifecycle = await this.deps.lifecycle(job, true);
      await lifecycle.beforeDispatch?.();
      await lifecycle.settle(job.receipt!);
      const unit = (
        job.binding.model.pricing?.inferencePricing as Record<string, { unit?: string }> | undefined
      )?.[job.binding.route.protocol]?.unit;
      job.billing =
        job.receipt?.dispatched === false ||
        (unit === 'token'
          ? Boolean(job.receipt?.usage)
          : job.receipt?.measurements?.some(
              (m) => m.unit === (unit === 'request' ? 'request' : 'video-second')
            ))
          ? 'recorded'
          : 'unconfirmed';
      job.state = job.terminalState!;
      job.nextPollAt = job.state === 'succeeded' ? this.now() : null;
      await this.save(job);
    }
    if (
      job.state === 'succeeded' &&
      job.delivery === 'pending' &&
      job.deliveryDeadline !== undefined &&
      this.now() >= job.deliveryDeadline
    ) {
      job.delivery = job.artifactId ? 'ready' : 'unavailable';
      if (job.lastFrameDelivery === 'pending') job.lastFrameDelivery = 'unavailable';
      job.errorCode = job.artifactId ? null : 'video_output_expired';
      job.nextPollAt = null;
    }
    if (job.state === 'succeeded' && job.delivery === 'pending') {
      try {
        // A bounded recovery download completes an already accepted effect. Current callers
        // authorize again when reading; an expired original login must not strand paid output.
        const download = async (url: string) => {
          if (job.binding.route.protocol === 'video.generations') await this.connection(job);
          return this.fetchPublic(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(180_000)
          });
        };
        const storedResult = job.observation?.result;
        let result = latestObservation?.result;
        if (storedResult?.kind === 'provider-lookup' && !result) {
          const response = await this.providerRequest(job, 'status');
          if (!response.ok) {
            await response.body?.cancel();
            fail('video_delivery_retry', 502);
          }
          latestObservation = await this.observation(job, 'status', response);
          result = latestObservation.result;
        } else if (!result && storedResult?.kind !== 'provider-lookup') result = storedResult;
        if (!job.artifactId) {
          if (!result) fail('video_result_unavailable', 502);
          const fileId = latestObservation?.fileId;
          if (fileId) {
            const metadata = await this.providerRequest(job, 'file', fileId);
            if (!metadata.ok) {
              await metadata.body?.cancel();
              fail('video_delivery_retry', 502);
            }
            const body = await this.json(metadata);
            const { adapter } = await this.connection(job);
            const url = await adapter!.downloadUrl(
              job.upstreamTaskId!,
              fileId,
              metadata.status,
              body
            );
            result = { kind: 'public-url', url };
          }
          let response =
            result.kind === 'provider-content'
              ? await this.providerRequest(job, 'content')
              : await download(result.url);
          if (result.kind === 'provider-content' && response.status === 302) {
            await response.body?.cancel();
            const { adapter } = await this.connection(job);
            if (!adapter?.contentRedirect) fail('video_invalid_result', 502);
            const target = parseVideoObservation(job.binding.route.protocol, {
              id: job.upstreamTaskId,
              status: 'succeeded',
              url: response.headers.get('location')
            }).result;
            if (target?.kind !== 'public-url') fail('video_invalid_result', 502);
            response = await download(target.url);
          }
          const saved = await this.storeOutput(job, response, 'video');
          job.artifactId = saved.id;
          job.artifactDigest = saved.digest ?? null;
          job.artifactBlobKey = saved.blobKey ?? null;
          if (job.lastFrameDelivery === 'pending') await this.save(job);
        }
        if (job.lastFrameDelivery === 'pending') {
          const frameUrl = latestObservation?.lastFrameUrl;
          if (frameUrl) {
            const saved = await this.storeOutput(job, await download(frameUrl), 'last-frame');
            job.lastFrameArtifactId = saved.id;
            job.lastFrameDelivery = 'ready';
          } else job.lastFrameDelivery = 'unavailable';
        }
        job.delivery = 'ready';
        job.nextPollAt = null;
        job.errorCode = null;
      } catch (error) {
        if (error instanceof VideoJobError && error.code === 'video_lease_lost') throw error;
        job.errorCode = job.artifactId ? 'video_last_frame_delivery_retry' : 'video_delivery_retry';
        job.nextPollAt = this.now() + 60_000;
      }
    }
    if (
      ['succeeded', 'failed', 'cancelled', 'outcome_unknown'].includes(job.state) &&
      job.delivery !== 'pending'
    )
      job.nextPollAt = null;
    await this.save(job, true);
  }
}
export interface VideoGatewayPumpOptions {
  baseIntervalMs?: number;
  maxIntervalMs?: number;
}
/** Host-owned lifecycle: restart discovers durable jobs; shutdown drains an in-flight bounded pass. */
export function startVideoGatewayPump(
  gateway: VideoGateway,
  onError?: (code: string) => void,
  options: VideoGatewayPumpOptions = {}
) {
  const baseMs = options.baseIntervalMs ?? 1000;
  const maxMs = options.maxIntervalMs ?? 30_000;
  if (
    !Number.isInteger(baseMs) ||
    baseMs < 10 ||
    baseMs > 86_400_000 ||
    !Number.isInteger(maxMs) ||
    maxMs < baseMs ||
    maxMs > 86_400_000
  ) {
    throw new Error('Invalid video gateway pump intervals');
  }
  let closed = false;
  let active: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt: number | undefined;
  let delayMs = baseMs;
  let overdueRetries = 0;
  let wakePending = false;
  let wakeVersion = 0;
  const scheduleDelay = (ms: number) => {
    if (closed) return;
    const bounded = Math.max(0, Math.ceil(ms));
    const targetAt = Date.now() + bounded;
    if (timer && scheduledAt !== undefined && scheduledAt <= targetAt) return;
    if (timer) clearTimeout(timer);
    scheduledAt = targetAt;
    timer = setTimeout(() => {
      timer = undefined;
      scheduledAt = undefined;
      run();
    }, bounded);
    timer.unref();
  };
  const run = () => {
    if (closed || active) return;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      scheduledAt = undefined;
    }
    const epoch = wakeVersion;
    let processed = 0;
    let failed = false;
    let runImmediately = false;
    const currentPass = (async () => {
      try {
        processed = await gateway.tick();
      } catch {
        failed = true;
        try {
          onError?.('video_pump_retry');
        } catch {
          // Reporter failure must not stop pump scheduling.
        }
      }
      if (closed) return;
      if (wakePending) {
        wakePending = false;
        delayMs = baseMs;
        overdueRetries = 0;
        runImmediately = true;
        return;
      }
      if (processed > 0 && !failed) {
        delayMs = baseMs;
        overdueRetries = 0;
        scheduleDelay(baseMs);
        return;
      }
      const next = delayMs;
      delayMs = Math.min(maxMs, delayMs * 2);
      const dueDelayMs = await gateway.nextPollDelayMs().catch(() => null);
      if (closed) return;
      if (wakePending || wakeVersion !== epoch) {
        wakePending = false;
        delayMs = baseMs;
        overdueRetries = 0;
        runImmediately = true;
        return;
      }
      if (dueDelayMs === 0) {
        if (overdueRetries === 0) {
          overdueRetries = 1;
          scheduleDelay(Math.min(next, baseMs, 100));
          return;
        }
        const futureDelayMs = await gateway.nextPollDelayMs('future').catch(() => null);
        if (closed) return;
        if (wakePending || wakeVersion !== epoch) {
          wakePending = false;
          delayMs = baseMs;
          overdueRetries = 0;
          runImmediately = true;
          return;
        }
        scheduleDelay(futureDelayMs === null ? next : Math.min(next, Math.max(10, futureDelayMs)));
        return;
      }
      overdueRetries = 0;
      scheduleDelay(dueDelayMs === null ? next : Math.min(next, dueDelayMs));
    })().finally(() => {
      if (active === currentPass) active = undefined;
      if (!closed && (runImmediately || wakePending)) {
        wakePending = false;
        delayMs = baseMs;
        overdueRetries = 0;
        run();
      }
    });
    active = currentPass;
  };
  const unsubscribe = gateway.onWake(() => {
    if (closed) return;
    wakeVersion += 1;
    delayMs = baseMs;
    if (active) {
      wakePending = true;
      return;
    }
    run();
  });
  run();
  return async () => {
    closed = true;
    unsubscribe();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      scheduledAt = undefined;
    }
    await active;
  };
}
