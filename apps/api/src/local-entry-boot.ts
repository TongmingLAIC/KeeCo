// Startup bootstrap: reports the module-load sentinel over the existing
// parent-process IPC channel BEFORE the main module graph is imported, then
// hands off to the unchanged entry. This file is the bundle entrypoint
// (scripts/build-api-bundle.mjs) so the desktop progress ring covers module
// loading; the dev tsc entry stays `dist/local-entry.js` with identical
// behavior to before.
import { LOCAL_HOST_STARTUP_MESSAGE } from '@keeco/contracts/local-browser-access';

if (process.connected)
  process.send?.({ type: LOCAL_HOST_STARTUP_MESSAGE, stage: 'module-load-start' }, () => {});

await import('./local-entry.js');
