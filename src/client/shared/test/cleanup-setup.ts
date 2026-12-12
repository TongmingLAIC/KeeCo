import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { resetServiceAvailabilityForTest } from '../api/serviceAvailability';

/**
 * Global render cleanup for every client test. Antd/rc-component hooks
 * (useDelayState et al.) schedule timer-driven setState calls; when a test
 * file forgets to unmount, those timers fire after the jsdom environment is
 * torn down and surface as flaky run-level "window is not defined" uncaught
 * exceptions (seen in NotificationsPage and KeyValueEditor). Cleanup is
 * idempotent, so files that already call it are unaffected.
 */
afterEach(() => {
  cleanup();
  resetServiceAvailabilityForTest();
});

afterAll(async () => {
  cleanup();
  // Antd Form's error debounce schedules 0/10 ms updates through useDelayState,
  // which does not cancel its timeout on unmount. Let those callbacks finish
  // while jsdom still exists; their errors remain visible to Vitest. Use a real
  // timer so a suite's fake clock cannot strand environment teardown.
  await act(async () => {
    await delay(20);
  });
});
