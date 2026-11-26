import { apiProblemBodyCode } from './errors';

const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const RETRY_DELAYS = [500, 1000, 2000, 4000, 4000, 4000, 4000, 4000, 4000];

/** A project-level refusal needs a user fix; waiting for host restart hides its recovery action. */
async function isProjectRefusal(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json' && mediaType !== 'application/problem+json') return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  const code = apiProblemBodyCode(body);
  return code === 'project_unavailable' || code === 'project_workspace_unavailable';
}

function waitForRetry(ms: number, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Recover explicitly declared reads across a short service restart. Commands
 * must never enter this path: an interrupted response does not prove no write.
 * Both the attempt count and recovery window are bounded; persistent failures
 * still reach the caller with their original status/body.
 */
export async function fetchReadWithRecovery(url: string, init: RequestInit): Promise<Response> {
  if (init.method !== 'GET' || init.body != null) return fetch(url, init);
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    let response: Response | undefined;
    let failure: unknown;
    try {
      response = await fetch(url, init);
      if (!TRANSIENT_STATUS.has(response.status) || (await isProjectRefusal(response)))
        return response;
    } catch (error) {
      init.signal?.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      failure = error;
    }
    const delay = RETRY_DELAYS[attempt];
    if (delay === undefined || Date.now() - started + delay > 30000) {
      if (response) return response;
      throw failure;
    }
    // Release failed response streams before trying the same read again.
    await response?.body?.cancel().catch(() => {});
    await waitForRetry(delay, init.signal);
  }
}
