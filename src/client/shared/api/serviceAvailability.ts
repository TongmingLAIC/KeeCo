import { useSyncExternalStore } from 'react';

/**
 * One outage has one cause. The transport reports every response here so the
 * shell can state that cause once, while the surfaces that failed because of
 * it stay quiet and read again when the service answers.
 */
type Phase = 'available' | 'suspect' | 'unavailable';

const CONFIRM_DELAY = 2000;
const PROBE_DELAYS = [2000, 3000, 5000, 8000, 15000];

let phase: Phase = 'available';
let timer: ReturnType<typeof setTimeout> | undefined;
let probing = false;
let probeAttempt = 0;
let probe: (() => Promise<unknown>) | undefined;
const listeners = new Set<() => void>();
const outageErrors = new WeakSet<Error>();
const outageTexts = new Set<string>();

function emit() {
  for (const listener of [...listeners]) listener();
}

function clearTimer() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
}

function runProbe() {
  clearTimer();
  if (!probe) {
    if (phase === 'suspect') confirmOutage();
    return;
  }
  if (probing) return;
  probing = true;
  // The probe travels through the transport, which reports its own outcome.
  void probe()
    .catch(() => {})
    .finally(() => {
      probing = false;
      if (phase === 'suspect') confirmOutage();
      else if (phase === 'unavailable') scheduleProbe();
    });
}

function scheduleProbe() {
  clearTimer();
  const delay = PROBE_DELAYS[Math.min(probeAttempt, PROBE_DELAYS.length - 1)]!;
  probeAttempt += 1;
  timer = setTimeout(runProbe, delay);
}

function confirmOutage() {
  phase = 'unavailable';
  probeAttempt = 0;
  scheduleProbe();
  emit();
}

export function setServiceProbe(next: () => Promise<unknown>): void {
  probe = next;
}

export function reportServiceReachable(): void {
  if (phase === 'available') return;
  const recovered = phase === 'unavailable';
  phase = 'available';
  clearTimer();
  outageTexts.clear();
  if (recovered) emit();
}

export function reportServiceOutage(): void {
  if (phase !== 'available') return;
  phase = 'suspect';
  timer = setTimeout(runProbe, CONFIRM_DELAY);
}

/** A response the application never produced: a proxy or a dead upstream answered. */
export function isOutageResponse(response: Response): boolean {
  if (response.status < 500) return false;
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  return type !== 'application/json' && type !== 'application/problem+json';
}

export async function observedFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    const response = await fetch(url, init);
    if (isOutageResponse(response)) reportServiceOutage();
    else reportServiceReachable();
    return response;
  } catch (error) {
    if (error instanceof TypeError && !init.signal?.aborted) reportServiceOutage();
    throw error;
  }
}

/** Remembers an error the outage produced, and the text a surface would show for it. */
export function markOutageError<T extends Error>(error: T): T {
  outageErrors.add(error);
  outageTexts.add(error.message);
  return error;
}

export function isOutageError(error: unknown): boolean {
  return error instanceof Error && outageErrors.has(error);
}

export function isServiceUnavailable(): boolean {
  return phase === 'unavailable';
}

/** True while the shell is already reporting the outage that produced this text. */
export function isReportedOutageText(text: unknown): boolean {
  return phase === 'unavailable' && typeof text === 'string' && outageTexts.has(text.trim());
}

export function retryServiceNow(): void {
  if (phase === 'unavailable') runProbe();
}

/** Test seam: one test's outage must not quiet the next test's surfaces. */
export function resetServiceAvailabilityForTest(): void {
  clearTimer();
  phase = 'available';
  probing = false;
  outageTexts.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useServiceUnavailable(): boolean {
  return useSyncExternalStore(subscribe, isServiceUnavailable, () => false);
}

export function onServiceRecovered(listener: () => void): () => void {
  let previous = isServiceUnavailable();
  return subscribe(() => {
    const current = isServiceUnavailable();
    if (previous && !current) listener();
    previous = current;
  });
}

if (typeof window !== 'undefined') window.addEventListener('online', retryServiceNow);
