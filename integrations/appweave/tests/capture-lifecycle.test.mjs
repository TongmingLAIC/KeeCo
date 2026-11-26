/* global AbortController */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { capture } from '../../../packages/plugins/src/modules/appweave/engine/capture.mjs';

for (const revoked of [false, true]) {
  test(`stopping during initial attachment settles and cleans up (revoked=${revoked})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'appweave-attach-stop-'));
    const controller = new AbortController();
    const deadline = new AbortController();
    const cleaned = [];
    const page = { isClosed: () => false, url: () => 'https://example.test/' };
    const session = {
      page,
      pageDir: root,
      stopRecording: async () => cleaned.push('network'),
      cdpSession: { detach: async () => cleaned.push('cdp') }
    };
    // A failed assertion must not leave the recorder's heartbeat keeping this process alive.
    t.mock.timers.enable({ apis: ['setInterval'] });
    syncBuiltinESMExports();
    const modules = {
      'page-trace-session.ts': {
        createPageSession: async () => session,
        finalizePageSession: async () => ({ traceDir: root })
      },
      'page-capture-service.ts': { capturePage: async () => {} },
      'popup-trace-recorder.ts': {
        PopupTraceRecorder: class {
          watch() {}
          async stop() {
            cleaned.push('popups');
          }
        }
      },
      'snapshot-trigger.ts': {
        SnapshotTrigger: class {
          async attach() {
            controller.abort(new Error('stopped during initial attachment'));
          }
          async dispose() {
            cleaned.push('snapshots');
          }
        }
      }
    };
    try {
      const recording = capture(
        { module: async (path) => modules[path.split('/').at(-1)] },
        root,
        { mode: 'record' },
        {
          page,
          signal: controller.signal,
          assertCurrent: async () => controller.signal.throwIfAborted(),
          revoked: () => revoked
        }
      );
      const result = Promise.race([
        recording,
        delay(1000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error('recording stayed pending after cancellation');
        })
      ]);
      if (revoked) await assert.rejects(result, /stopped during initial attachment/);
      else assert.equal((await result).stoppedEarly, true);
      assert.deepEqual(cleaned, ['popups', 'snapshots', 'network', 'cdp']);
    } finally {
      deadline.abort();
      t.mock.timers.reset();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
}
