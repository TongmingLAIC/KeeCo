import { useEffect, useState } from 'react';
import { readHostBridge } from './hostBridge';
import { hostCapability } from './hostCapabilities';

function entryHash(root: ParentNode) {
  const entries = root.querySelectorAll('script[type="module"][src^="/assets/index-"]');
  if (entries.length !== 1) return null;
  return entries[0].getAttribute('src')?.match(/^\/assets\/index-([\w-]{8,})\.js$/)?.[1] ?? null;
}

async function publishedEntry(signal: AbortSignal) {
  const url = new URL('/index.html', location.origin).href;
  const response = await fetch(url, {
    signal,
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: { Accept: 'text/html' }
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    Number(response.headers.get('age')) > 0 ||
    !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') ?? '')
  )
    return null;

  // Parse inertly so a sign-in page cannot start loading its resources in this tab.
  const template = document.createElement('template');
  template.innerHTML = await response.text();
  if (!template.content.querySelector('#root > .keeco-startup[data-boot]')) return null;
  return entryHash(template.content);
}

export function useWebUpdate(enabled = true) {
  const [update, setUpdate] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || import.meta.env.DEV || readHostBridge() || hostCapability('mobileRuntime'))
      return;
    const current = entryHash(document.head);
    if (!current) return;
    let lastCheck = Date.now();
    let pending: AbortController | undefined;
    async function check() {
      if (document.hidden || !navigator.onLine || pending || Date.now() - lastCheck < 60_000)
        return;
      lastCheck = Date.now();
      const request = new AbortController();
      pending = request;
      const timeout = setTimeout(() => request.abort(), 10_000);
      try {
        const next = await publishedEntry(request.signal);
        if (next && !request.signal.aborted) setUpdate(next === current ? null : next);
      } catch {
        // A failed probe should leave the current workspace undisturbed.
      } finally {
        clearTimeout(timeout);
        pending = undefined;
      }
    }
    const timer = setInterval(check, 5 * 60_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      pending?.abort();
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
      window.removeEventListener('focus', check);
    };
  }, [enabled]);
  return enabled ? update : null;
}
