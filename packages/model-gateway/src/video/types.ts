import type { VideoInput, VideoObservation, NativeReceipt } from '@keeco/model-adapters';
import type { AuthorizedNativeBinding } from '../native-binding.js';
import type { ModelPrincipal } from '../resolver.js';

export type VideoState =
  | 'queued'
  | 'admitting'
  | 'submitting'
  | 'running'
  | 'settling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';
export interface VideoJob {
  id: string;
  principal: ModelPrincipal;
  gatewayKeyId?: string;
  remoteAddress?: string | null;
  idempotencyKey: string;
  inputDigest: string;
  input: VideoInput;
  /** Credentials are deliberately blank; the host resolves current credentials at every call. */
  binding: AuthorizedNativeBinding;
  graphSnapshot: string;
  eventId: string;
  reservationId: string;
  state: VideoState;
  terminalState?: 'succeeded' | 'failed' | 'cancelled' | 'outcome_unknown';
  receipt?: NativeReceipt;
  upstreamTaskId?: string;
  observation?: Omit<VideoObservation, 'result' | 'lastFrameUrl'> & {
    result?: VideoObservation['result'] | { kind: 'provider-lookup' };
  };
  artifactId?: string;
  artifactDigest?: string | null;
  artifactBlobKey?: string | null;
  lastFrameArtifactId?: string;
  lastFrameDelivery?: 'pending' | 'ready' | 'unavailable';
  deliveryDeadline?: number;
  delivery: 'pending' | 'ready' | 'unavailable';
  billing: 'pending' | 'recorded' | 'unconfirmed';
  cancelRequested: boolean;
  upstreamCanCancel?: boolean;
  cancellationAccepted?: boolean;
  errorCode: string | null;
  pollFailures: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  nextPollAt: number | null;
  leaseToken: string | null;
  leaseUntil: number;
}
export interface VideoJobStore {
  retained(fact: {
    artifactId: string;
    digest: string | null;
    blobKey: string | null;
  }): Promise<boolean>;
  create(job: VideoJob): Promise<VideoJob>;
  get(id: string): Promise<VideoJob | null>;
  find(principal: ModelPrincipal, idempotencyKey: string): Promise<VideoJob | null>;
  list(principal: ModelPrincipal, model?: string): Promise<VideoJob[]>;
  claim(now: number, leaseMs: number, id?: string): Promise<VideoJob | null>;
  nextPollAt?(now: number, after?: number): Promise<number | null>;
  save(job: VideoJob, now: number): Promise<boolean>;
  cancel(id: string, principal: ModelPrincipal, now: number): Promise<void>;
}

export function supportsVideoCancellation(job: VideoJob) {
  return job.upstreamCanCancel ?? job.binding.route.protocol === 'runway.video';
}

/** No prompt, credential, raw provider error or signed upstream result URL leaves the task store. */
export function videoJobView(job: VideoJob) {
  return {
    id: job.id,
    model: job.input.model,
    modelCatalogId: job.binding.model.id,
    status: job.state,
    progress: job.observation?.progress ?? null,
    cancelRequested: job.cancelRequested,
    canCancel:
      ['queued', 'admitting'].includes(job.state) ||
      (['running', 'submitting'].includes(job.state) && supportsVideoCancellation(job)),
    delivery: job.delivery,
    billing: job.billing,
    artifactId: job.artifactId ?? null,
    ...(job.lastFrameDelivery && {
      lastFrameArtifactId: job.lastFrameArtifactId ?? null,
      lastFrameDelivery: job.lastFrameDelivery
    }),
    errorCode: job.errorCode,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    requestId: job.id
  };
}
export class VideoJobError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number
  ) {
    super(code);
  }
}
