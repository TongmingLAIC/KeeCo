import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { z } from 'zod';
import {
  sessionEventsPageSchema,
  sessionPreviewFrameSchema,
  readPeerSessionFragments,
  readPeerSessionResource
} from '@keeco/contracts';
import { apiProblemCode } from '@keeco/shared/api/errors';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import { apiCommand, apiErrorFromResponse, ApiError, type RequestOptions } from '../../shared/api';
import { filePreviewByteLimit, filePreviewKind } from '../../shared/domain/artifactPayload';
import * as local from './sessionApi';
import { waitForRetry } from '../../shared/api/readRecovery';
import { deliverSessionPoll } from '../../shared/api/sessionPoll';
import * as submissions from './submission';

const targetSchema = z.strictObject({
  pairingId: z.string().uuid({ version: 'v7' }),
  grantId: z.string().uuid({ version: 'v7' }),
  deviceId: z.string().uuid({ version: 'v7' }),
  sessionId: z.string().uuid({ version: 'v7' })
});
const pollPageSchema = sessionEventsPageSchema.extend({
  previews: z
    .array(
      z.strictObject({ seq: z.number().int().nonnegative(), frame: sessionPreviewFrameSchema })
    )
    .optional(),
  nextPreviewSeq: z.number().int().nonnegative().optional(),
  previewPending: z.boolean().optional(),
  previewsTruncated: z.boolean().optional()
});
export type RemoteSessionTarget = z.infer<typeof targetSchema>;
export type SessionClient = ReturnType<typeof local.createSessionApi> &
  Pick<
    typeof local,
    | 'answerSessionQuestions'
    | 'answerSessionQuestion'
    | 'decideRunApproval'
    | 'getSurface'
    | 'actOnSurface'
  >;
const Context = createContext<{ api: SessionClient; target: RemoteSessionTarget | null } | null>(
  null
);
export function useSessionApi(): SessionClient {
  return useContext(Context)?.api ?? local;
}
export function useSessionSubmission() {
  const scoped = useContext(Context);
  return useMemo(
    () => (scoped?.target ? submissions.createSessionSubmission(scoped.api) : submissions),
    [scoped]
  );
}
export function useRemoteSession() {
  return useContext(Context)?.target ?? null;
}
export function remoteSessionKey(target: RemoteSessionTarget) {
  return `${target.deviceId}:${target.pairingId}:${target.sessionId}:${target.grantId}`;
}
export function remoteSessionLink(target: RemoteSessionTarget) {
  return `/session/${target.sessionId}?${new URLSearchParams({ device: target.deviceId, pairing: target.pairingId, grant: target.grantId })}`;
}

function readRemoteFile(
  read: (offset: number) => Promise<unknown>,
  maxBytes: (name: string, mediaType: string) => number,
  signal?: AbortSignal | null
) {
  return readPeerSessionResource(async (offset) => {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        return await read(offset);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 5) throw error;
        await waitForRetry(2000 * 2 ** attempt, signal);
      }
    }
  }, maxBytes);
}

export function createRemoteSessionApi(target: RemoteSessionTarget): SessionClient {
  const transportDenials = new WeakSet<object>();
  const base = '/api/v1/sessions/' + encodeURIComponent(target.sessionId);
  const pagedReads = new Set([base, base + '/items', base + '/events', base + '/fork-origin']);
  const pageLimits = new Map<string, number>();
  const exchange = (
    path: string,
    options: RequestOptions,
    readFragment?: { offset: number; digest?: string | undefined }
  ) => {
    if (options.rawBody) throw new ApiError(403, '此资源未获远端授权');
    const query: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.query ?? {}))
      if (value != null) query[key] = String(value);
    const command = (signal: RequestOptions['signal']) =>
      apiCommand<{ status: number; body: unknown }>(
        '/api/v1/connectors/devices/lan/sessions-request',
        {
          version: 1,
          pairingId: target.pairingId,
          grantId: target.grantId,
          targetDeviceId: target.deviceId,
          sessionId: target.sessionId,
          path,
          method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
          query,
          ...(readFragment ? { readFragment } : {}),
          ...(options.body === undefined ? {} : { body: options.body })
        },
        { signal }
      );
    // The outer command transports both reads and writes. Only a remote GET
    // has a read deadline and may be started again after a lost native response.
    const result =
      options.method === 'GET'
        ? withRequestDeadline(options.signal, 30_000, command)
        : command(options.signal);
    return result.catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new ApiError(408, '读取超时，请重试', { code: 'request_timeout' });
      }
      if (error instanceof ApiError && (error.status === 401 || error.status === 403))
        transportDenials.add(error);
      throw error;
    });
  };
  const asResponse = (result: { status: number; body: unknown }) =>
    new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { 'content-type': 'application/json' }
    });
  const readResource = (
    sessionId: string,
    resourceId: string,
    versionRef: string,
    maxBytes: (name: string, mediaType: string) => number,
    signal?: AbortSignal
  ) => {
    if (sessionId !== target.sessionId) throw new ApiError(403, '此资源未获远端授权');
    return readRemoteFile(
      async (offset) => {
        const response = await exchange(base + '/resource-content', {
          method: 'GET',
          query: { resourceId, versionRef, offset },
          signal
        });
        if (response.status !== 200) throw await apiErrorFromResponse(asResponse(response));
        return response.body;
      },
      maxBytes,
      signal
    );
  };
  const readFragments = async (path: string, options: RequestOptions) => {
    try {
      const result = await readPeerSessionFragments((fragment) =>
        exchange(path, options, fragment)
      );
      if (result.status >= 400) throw await apiErrorFromResponse(asResponse(result));
      return result.body;
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 400 ||
          error.status === 501 ||
          apiProblemCode(error) === 'peer_operation_unavailable')
      ) {
        throw new ApiError(
          413,
          '这条会话记录超过设备的读取上限，请更新两台设备上的 KeeCo 后重试。',
          { code: 'peer_response_too_large' }
        );
      }
      throw error;
    }
  };
  const request = async <T,>(path: string, options: RequestOptions = {}): Promise<T> => {
    const paged = options.method === 'GET' && pagedReads.has(path);
    const requested = Number(options.query?.limit ?? 100);
    let limit = Math.min(pageLimits.get(path) ?? requested, requested);
    for (;;) {
      const page =
        limit === requested ? options : { ...options, query: { ...options.query, limit } };
      try {
        const result = await exchange(path, page);
        if (result.status >= 400) throw await apiErrorFromResponse(asResponse(result));
        return result.body as T;
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.status === 413 &&
          path === base + '/resource-links' &&
          !page.signal?.aborted
        )
          return (await readFragments(path, page)) as T;
        if (
          !(error instanceof ApiError) ||
          error.status !== 413 ||
          !paged ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          options.signal?.aborted
        )
          throw error;
        // The cursor stays unchanged until a whole authorized page is received.
        if (limit === 1) return (await readFragments(path, page)) as T;
        limit = Math.max(1, Math.floor(limit / 2));
        pageLimits.set(path, Math.min(pageLimits.get(path) ?? limit, limit));
      }
    }
  };
  const api = local.createSessionApi({
    apiResponse: async (path, options = {}) => asResponse(await exchange(path, options)),
    apiRequest: request,
    apiGet: (path, options) => request(path, { ...options, method: 'GET' }),
    apiCommand: (path, body, options) => request(path, { ...options, method: 'POST', body })
  });
  const denied = async (): Promise<never> => {
    throw new ApiError(403, '此操作未获远端授权');
  };
  return {
    ...api,
    downloadSessionResource: denied,
    async readSessionResourceBlob(sessionId, resourceId, versionRef, mediaType, signal) {
      const { bytes } = await readResource(
        sessionId,
        resourceId,
        versionRef,
        (name, type) => filePreviewByteLimit(filePreviewKind(name, type)),
        signal
      );
      return new Blob([bytes], { type: mediaType });
    },
    async readSessionResourceText(sessionId, resourceId, versionRef, signal) {
      const { bytes } = await readResource(
        sessionId,
        resourceId,
        versionRef,
        () => filePreviewByteLimit('text'),
        signal
      );
      return local.decodeSessionResourceText(bytes);
    },
    answerSessionQuestions: (sessionId, answers) =>
      request(`/api/v1/genui/sessions/${encodeURIComponent(sessionId)}/questions/answers`, {
        method: 'POST',
        body: { answers }
      }),
    answerSessionQuestion: (sessionId, questionId, input) =>
      request(
        `/api/v1/genui/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}/answers`,
        { method: 'POST', body: input }
      ),
    decideRunApproval: (runId, callId, input) =>
      input.decision === 'task'
        ? denied()
        : request(
            `/api/v1/genui/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(callId)}`,
            { method: 'POST', body: input }
          ),
    getSurface: denied,
    actOnSurface: denied,
    getSessionConnectionRequests: denied,
    respondConnectionRequest: denied,
    async streamSessionEvents(sessionId, cursor, handlers, signal) {
      let next = cursor;
      let previewSeq: number | undefined;
      while (!signal.aborted) {
        let delay = 1000;
        try {
          const outcome = pollPageSchema.parse(
            await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
              method: 'GET',
              query: {
                ...(next ? { cursor: next } : {}),
                ...(previewSeq === undefined ? { from: 'head' } : {}),
                previewSeq: previewSeq ?? 0
              },
              signal
            })
          );
          if (signal.aborted) return;
          const {
            previews = [],
            nextPreviewSeq,
            previewsTruncated,
            previewPending,
            ...page
          } = outcome;
          if (previews.some((entry) => entry.frame.sessionId !== sessionId))
            throw new Error('remote_preview_session_mismatch');
          if (previewsTruncated) handlers.onEnvelope({ kind: 'preview_reset' });
          if (page.resyncRequired) {
            handlers.onEnvelope({ kind: 'events', page });
            return;
          }
          deliverSessionPoll(
            page.events,
            previews,
            (entry) => handlers.onEnvelope({ kind: 'preview', frame: entry.frame }),
            () => handlers.onEnvelope({ kind: 'events', page })
          );
          next = page.cursor;
          if (nextPreviewSeq !== undefined) previewSeq = nextPreviewSeq;
          // Peer transports allow 180 session requests/minute. Leave room for
          // item refreshes, submission status and controls during long answers.
          if (previewPending || previews.length || page.events.length) delay = 750;
        } catch (error) {
          if (signal.aborted) return;
          handlers.onServerError?.(
            error instanceof ApiError && transportDenials.has(error)
              ? 'SESSION_REVOKED'
              : error instanceof ApiError && error.status === 404
                ? 'session_not_found'
                : 'STREAM_DISCONNECTED'
          );
          return;
        }
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, delay);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    }
  };
}
export function SessionAccessProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const params = useParams();
  const value = useMemo(() => {
    const query = new URLSearchParams(location.search);
    const remote = query.has('device') || query.has('pairing') || query.has('grant');
    if (!remote) return { api: local, target: null };
    const parsed = targetSchema.safeParse({
      deviceId: query.get('device'),
      pairingId: query.get('pairing'),
      grantId: query.get('grant'),
      sessionId: params.sessionId ?? params.id
    });
    if (!parsed.success) return null;
    return { target: parsed.data, api: createRemoteSessionApi(parsed.data) };
  }, [location.search, params.sessionId, params.id]);
  if (!value)
    return (
      <StatusNotice as="p" tone="error" role="alert">
        设备会话地址无效
      </StatusNotice>
    );
  return (
    <Context.Provider value={value}>
      <div
        className="sess-access-root"
        style={{ display: 'contents' }}
        key={value.target ? remoteSessionKey(value.target) : 'local'}
      >
        {children}
      </div>
    </Context.Provider>
  );
}
