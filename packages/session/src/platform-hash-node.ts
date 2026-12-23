import { createHash } from 'node:crypto';

import { setDefaultSessionsHash, setDefaultSessionsKeyOrder } from './platform-hash.js';

/**
 * Node reference implementation of the sessions hash port, installed as the
 * process default by the service's Node entry points — the exact Node call
 * the stores used before the seam. The key-order default is the store's
 * original `localeCompare`, so persisted fingerprints reproduce unchanged.
 */
export function installNodeSessionsHash(): void {
  setDefaultSessionsHash({
    sha256Hex(text) {
      return createHash('sha256').update(text, 'utf8').digest('hex');
    }
  });
  setDefaultSessionsKeyOrder({ compare: (left, right) => left.localeCompare(right) });
}

installNodeSessionsHash();
