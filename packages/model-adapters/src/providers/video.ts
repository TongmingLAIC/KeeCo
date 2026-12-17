import {
  videoFrameTypes,
  videoFrameBase64Limit,
  videoInputOptions
} from '@keeco/contracts/model-protocol';
import type { ModelUnitUsage } from '@keeco/contracts/model-usage';
import { readPath, readStringPath, isDoneStatus } from '../omniroute/video/job-values.js';
import { ProviderHttpError } from './errors.js';
import type { ProviderUsage } from './types.js';
import { videoTaskProtocol, videoTaskProtocols, type VideoTaskProtocol } from './catalog.js';

type VideoFrame = { type: 'base64'; media_type: string; data: string };

export interface VideoInput {
  model: string;
  prompt: string;
  seconds: number;
  size: string;
  /** A bounded inline image, materialized by the gateway before submission. */
  image?: VideoFrame;
  lastFrame?: VideoFrame;
  returnLastFrame?: boolean;
}
const invalid = (): never => {
  throw new ProviderHttpError(
    'provider_unsupported_protocol',
    400,
    'Invalid video input or unsupported provider parameters'
  );
};
export function validateVideoInput(raw: Record<string, unknown>): VideoInput {
  if (
    Object.keys(raw).some(
      (key) =>
        !['model', 'prompt', 'seconds', 'size', 'image', 'lastFrame', 'returnLastFrame'].includes(
          key
        )
    ) ||
    typeof raw['model'] !== 'string' ||
    !raw['model'].trim() ||
    raw['model'].length > 512 ||
    typeof raw['prompt'] !== 'string' ||
    !raw['prompt'].trim() ||
    raw['prompt'].length > 26000 ||
    !Number.isSafeInteger(raw['seconds']) ||
    Number(raw['seconds']) < 1 ||
    Number(raw['seconds']) > 30 ||
    typeof raw['size'] !== 'string' ||
    !/^\d{3,4}x\d{3,4}$/.test(raw['size']) ||
    (raw['returnLastFrame'] !== undefined && typeof raw['returnLastFrame'] !== 'boolean')
  )
    invalid();
  const image = validateFrame(raw['image']);
  const lastFrame = validateFrame(raw['lastFrame']);
  if (lastFrame && !image) invalid();
  if ((image?.data.length ?? 0) + (lastFrame?.data.length ?? 0) > videoFrameBase64Limit) invalid();
  return {
    model: String(raw['model']),
    prompt: String(raw['prompt']),
    seconds: Number(raw['seconds']),
    size: String(raw['size']),
    ...(image ? { image } : {}),
    ...(lastFrame ? { lastFrame } : {}),
    ...(raw['returnLastFrame'] === true ? { returnLastFrame: true } : {})
  };
}

function validateFrame(value: unknown): VideoFrame | undefined {
  if (value === undefined || value === null) return;
  const image = value as VideoFrame;
  if (
    image.type !== 'base64' ||
    !videoFrameTypes.some((type) => type === image.media_type) ||
    typeof image.data !== 'string' ||
    image.data.length > videoFrameBase64Limit ||
    image.data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data) ||
    !image.data.length
  )
    invalid();
  return { type: image.type, media_type: image.media_type, data: image.data };
}

export function videoCanCancel(protocol: string): boolean {
  const task = videoTaskProtocol(protocol);
  return !!task && 'cancel' in task;
}
export function videoHeaders(protocol: string): Record<string, string> {
  const task = videoTaskProtocol(protocol);
  return task && 'headers' in task ? task.headers : {};
}
type VideoSubmit = { path: string; body: Record<string, unknown> };

const arkFrame = (image: VideoFrame, role: 'first_frame' | 'last_frame') => ({
  type: 'image_url',
  role,
  image_url: { url: `data:${image.media_type};base64,${image.data}` }
});

const videoSubmitters: {
  readonly [P in VideoTaskProtocol]: (model: string, input: VideoInput) => VideoSubmit;
} = {
  /** @omniroute Adapted sora-job submit/status/content contract, without its in-request polling loop.
   * The compatible JSON task protocol is explicit; it does not claim availability of OpenAI Sora.
   */
  'omniroute.video-job': (model, input) => {
    if (input.image) invalid();
    return {
      path: videoTaskProtocols['omniroute.video-job'].create,
      body: { model, prompt: input.prompt, seconds: String(input.seconds), size: input.size }
    };
  },
  'runway.video': (model, input) => ({
    path: input.image
      ? videoTaskProtocols['runway.video'].image
      : videoTaskProtocols['runway.video'].create,
    body: {
      model,
      promptText: input.prompt,
      duration: input.seconds,
      ratio: input.size.replace('x', ':'),
      ...(input.image
        ? { promptImage: `data:${input.image.media_type};base64,${input.image.data}` }
        : {})
    }
  }),
  'ark.video': (model, input) => {
    const { sizes, minSeconds, maxSeconds } = videoInputOptions('ark.video');
    const ratio = sizes?.get(input.size);
    if (!ratio || input.seconds < minSeconds || input.seconds > maxSeconds) return invalid();
    return {
      path: videoTaskProtocols['ark.video'].create,
      body: {
        model,
        content: [
          { type: 'text', text: input.prompt },
          ...(input.image ? [arkFrame(input.image, 'first_frame')] : []),
          ...(input.lastFrame ? [arkFrame(input.lastFrame, 'last_frame')] : [])
        ],
        duration: input.seconds,
        resolution: '720p',
        ratio: input.image ? 'adaptive' : ratio,
        return_last_frame: input.returnLastFrame === true
      }
    };
  }
};

export function prepareVideoSubmit(
  protocol: string,
  model: string,
  input: VideoInput
): VideoSubmit {
  const task = videoTaskProtocol(protocol);
  if (!task || ((input.lastFrame || input.returnLastFrame) && !('lastFrameUrl' in task)))
    return invalid();
  return videoSubmitters[protocol as VideoTaskProtocol](model, input);
}
export function videoTaskPath(protocol: string, taskId: string, prefix?: string): string {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(taskId))
    throw new ProviderHttpError('provider_invalid_response', 502, 'Invalid video task identity');
  const base = prefix ?? videoTaskProtocol(protocol)?.status ?? '/videos';
  return `${base}/${taskId}`;
}
export type VideoObservation = {
  taskId: string;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress: number | null;
  result?: { kind: 'provider-content' } | { kind: 'public-url'; url: string };
  lastFrameUrl?: string;
  downloadTtlMs?: number;
  usage?: ProviderUsage;
  measurements?: ModelUnitUsage[];
};

/** Some providers acknowledge submission with a task ID and report state only on GET. */
export function parseVideoAcceptance(protocol: string, raw: unknown): VideoObservation {
  const task = videoTaskProtocol(protocol);
  const deferred = !!task && 'deferredStatus' in task;
  return parseVideoObservation(
    protocol,
    deferred && raw && typeof raw === 'object' ? { status: 'queued', ...raw } : raw
  );
}

function publicResultUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ProviderHttpError('provider_invalid_response', 502, 'Invalid video result');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash)
    throw new ProviderHttpError('provider_invalid_response', 502, 'Unsafe video result URL');
  return url;
}

export function parseVideoObservation(
  protocol: string,
  raw: unknown,
  expectedId?: string,
  adapter?: { readonly contentPath?: string }
): VideoObservation {
  const id = readStringPath(raw, 'id');
  if (!id || (expectedId && expectedId !== id))
    throw new ProviderHttpError('provider_invalid_response', 502, 'Video task identity mismatch');
  videoTaskPath(protocol, id);
  const status = readStringPath(raw, 'status');
  if (
    !status ||
    (adapter &&
      !['queued', 'running', 'succeeded', 'completed', 'failed', 'cancelled'].includes(status))
  )
    throw new ProviderHttpError('provider_invalid_response', 502, 'Missing video task status');
  const normalized = status.toLowerCase();
  const done = isDoneStatus(status, ['completed', 'succeeded'], ['failed', 'expired']);
  const state = ['canceled', 'cancelled'].includes(normalized)
    ? 'cancelled'
    : done === 'done'
      ? 'succeeded'
      : done === 'failed'
        ? 'failed'
        : 'running';
  const progress = readPath(raw, 'progress');
  // Only upstream-reported usage is a receipt; requested duration is merely a reservation.
  const duration = readPath(raw, 'usage.video_seconds');
  const measurements: ModelUnitUsage[] = [];
  if (
    (typeof duration === 'number' || typeof duration === 'string') &&
    /^\d+(?:\.\d{1,6})?$/.test(String(duration)) &&
    Number(duration) <= 86400
  )
    measurements.push({ unit: 'video-second', quantity: String(duration) });
  if (state === 'succeeded') measurements.push({ unit: 'request', quantity: '1' });
  const task = adapter
    ? {
        resultUrl: 'url',
        lastFrameUrl: 'last_frame_url',
        completionTokens: 'usage.completion_tokens',
        resultTtlMs: 24 * 60 * 60 * 1000,
        ...(adapter.contentPath && { content: true })
      }
    : videoTaskProtocol(protocol);
  const completionTokens =
    task && 'completionTokens' in task ? readPath(raw, task.completionTokens) : undefined;
  const usage =
    typeof completionTokens === 'number' &&
    Number.isSafeInteger(completionTokens) &&
    completionTokens >= 0
      ? { promptTokens: 0, completionTokens, totalTokens: completionTokens }
      : undefined;
  let result: VideoObservation['result'];
  let lastFrameUrl: string | undefined;
  if (state === 'succeeded') {
    const url = readStringPath(raw, task?.resultUrl ?? 'url');
    if (url) result = { kind: 'public-url', url: publicResultUrl(url) };
    else if (task && 'content' in task) result = { kind: 'provider-content' };
    else throw new ProviderHttpError('provider_invalid_response', 502, 'Missing video result');
    const frame =
      task && 'lastFrameUrl' in task ? readStringPath(raw, task.lastFrameUrl) : undefined;
    if (frame) lastFrameUrl = publicResultUrl(frame);
  }
  return {
    taskId: id,
    state,
    progress:
      typeof progress === 'number' && Number.isFinite(progress)
        ? Math.min(100, Math.max(0, progress))
        : null,
    ...(result ? { result } : {}),
    ...(lastFrameUrl ? { lastFrameUrl } : {}),
    ...(result && task && 'resultTtlMs' in task ? { downloadTtlMs: task.resultTtlMs } : {}),
    ...(usage ? { usage } : {}),
    ...(measurements.length ? { measurements } : {})
  };
}
