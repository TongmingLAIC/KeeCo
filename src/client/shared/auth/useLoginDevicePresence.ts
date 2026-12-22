import { useEffect } from 'react';
import { apiRequest } from '../api/client';
import { hostCapability } from '../host/hostCapabilities';

/**
 * One connection per tab; the server aggregates these by the durable device.
 *
 * Web pages keep the WebSocket heartbeat; native containers do not get one.
 * The trusted host serves no webpage presence endpoint on ANY document the
 * container can load — connecting from it would at best loop reconnects and
 * at worst crash: a custom application scheme (capacitor://localhost,
 * ionic://, file:) makes WK WebView's WebSocket constructor throw a
 * synchronous SyntaxError, and that throw escaping the auth effect unmounts
 * the React root (the observed post-login white screen). Both refusal
 * checks run BEFORE any URL/WebSocket allocation, and construction stays
 * guarded so a synchronous platform refusal can never crash the app; the
 * native /me projection additionally reports `loginPresence` unavailable.
 */

const defaultLocationHrefReader = (): string => {
  if (typeof window === 'undefined') return '';
  return window.location.href;
};

/**
 * Test-only location injection: jsdom's window.location is sealed
 * (non-configurable), so scheme-dependent presence behavior cannot be
 * exercised by mocking location itself. `null` restores the real reader.
 */
let readLocationHref = defaultLocationHrefReader;

export function setPresenceLocationHrefReaderForTest(reader: (() => string) | null): void {
  readLocationHref = reader ?? defaultLocationHrefReader;
}

export function useLoginDevicePresence(signedIn: boolean, accountId?: string) {
  useEffect(() => {
    if (!signedIn || typeof WebSocket === 'undefined') return;
    // A native bridge carrier means the trusted host owns presence (today by
    // reporting it unavailable): there is no webpage presence server to dial
    // — including on the HTTPS-served WebView some containers use — so never
    // allocate the socket there, whatever the document scheme says.
    if (!hostCapability('loginDevices')) return;
    const href = readLocationHref();
    let documentUrl: URL;
    try {
      documentUrl = new URL(href);
    } catch {
      return; // no usable document origin to connect from
    }
    // Only real web origins carry the presence endpoint. Custom application
    // schemes reject the ws/wss URL synchronously; refuse instead of
    // constructing one the platform will throw on.
    if (documentUrl.protocol !== 'http:' && documentUrl.protocol !== 'https:') return;
    let disposed = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const connect = () => {
      if (disposed) return;
      try {
        const url = new URL('/api/v1/account/devices/presence', href);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(url);
      } catch {
        // A synchronous URL/WebSocket construction failure must never escape
        // the auth effect (it unmounts the React root). Stand down without
        // retrying toward an origin the platform just refused.
        return;
      }
      socket.onopen = () => {
        delay = 1000;
      };
      socket.onclose = () => {
        if (disposed) return;
        // A revoked device must leave the authenticated UI, not reconnect forever.
        void apiRequest('/api/v1/account/devices')
          .then(() => {
            if (!disposed) {
              retry = setTimeout(connect, delay);
              delay = Math.min(delay * 2, 30_000);
            }
          })
          .catch(() => {
            if (!disposed) retry = setTimeout(connect, 30_000);
          });
      };
      socket.onerror = () => socket?.close();
    };
    connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [signedIn, accountId]);
}
