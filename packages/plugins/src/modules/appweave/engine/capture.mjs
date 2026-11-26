/* global AbortController */
import { setInterval, clearInterval } from 'node:timers';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { newEntityId } from '@keeco/ids';
import { jsonFile } from './state.mjs';

/** Borrow only the host-selected page. Upstream owns evidence extraction, not the browser. */
export async function capture(upstream, directory, input, call) {
  const { page, signal, assertCurrent } = call;
  if (!page || page.isClosed()) throw Error('appweave_browser_required');
  const origin = new URL(page.url()).origin;
  if (!/^https?:/.test(origin)) throw Error('appweave_website_required');
  await assertCurrent();
  const prefix = 'tracer-webapp/apps/server/src/';
  const { createPageSession, finalizePageSession } = await upstream.module(
    prefix + 'services/page-trace-session.ts'
  );
  const { capturePage } = await upstream.module(prefix + 'services/page-capture-service.ts');
  const { PopupTraceRecorder } = await upstream.module(prefix + 'services/popup-trace-recorder.ts');
  const { SnapshotTrigger } = await upstream.module(prefix + 'services/snapshot-trigger.ts');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sessions = new Map(),
    triggers = [],
    failures = [];
  let invalid;
  const inScope = () =>
    [page, ...sessions.keys()].every(
      (p) => p.isClosed() || p.url() === 'about:blank' || new URL(p.url()).origin === origin
    );
  const check = async () => {
    signal.throwIfAborted();
    await assertCurrent();
    if (!inScope()) throw Error('appweave_browser_origin_changed');
  };
  const options = { cdpPort: 0, targetHint: '', captureBefore: true, pageName: 'KeeCo' };
  const attach = async (target, parent, early) => {
    await check();
    if (target.url() === 'about:blank')
      await target.waitForURL((url) => url.href !== 'about:blank', { timeout: 5000 });
    const url = target.url();
    if (url !== 'about:blank' && new URL(url).origin !== origin)
      throw Error('appweave_popup_origin_denied');
    // Prefix by an external capture key, not the time-prefixed host UUID (which shares its first bytes).
    const key = newEntityId().replaceAll('-', '').slice(-8);
    const session = await createPageSession(
      undefined,
      key,
      options,
      directory,
      Date.now(),
      target,
      parent?.profile,
      early,
      { origin, active: () => !signal.aborted && !invalid }
    );
    sessions.set(target, session);
    const trigger = new SnapshotTrigger(target, join(session.pageDir, 'snapshots'), {
      includeContextPages: false,
      capture: async (targetPage, outputDir, level) => {
        await check();
        if (new URL(targetPage.url()).origin !== origin)
          throw Error('appweave_snapshot_origin_denied');
        return capturePage({
          page: targetPage,
          cdpPort: 0,
          targetHint: '',
          outputDir,
          basename: 'snap',
          skipHeavy: level === 'L1'
        });
      }
    });
    triggers.push(trigger);
    await trigger.attach();
    return session;
  };
  const popups = new PopupTraceRecorder(
    async (child, parent, early) => {
      await popups.waitFor(parent);
      await attach(child, sessions.get(parent), early);
    },
    async (child) => {
      await sessions.get(child)?.stopRecording();
    },
    async (_child, _parent, _error) => {
      failures.push('popup_capture_failed');
    },
    {
      strictScope: true,
      allowsPage: (target) => !target.isClosed() && new URL(target.url()).origin === origin
    }
  );
  const abort = new AbortController();
  const stop = () => abort.abort();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let heartbeat;
  let stopped = false;
  try {
    await attach(page);
    popups.watch(page);
    heartbeat = setInterval(() => {
      void check().catch((error) => {
        // A stopped call ends the recording below; it is not a page that left its scope.
        if (signal.aborted) return;
        invalid = error;
        abort.abort();
      });
    }, 250);
    if (input.mode === 'explore') {
      const { runExploration } = await upstream.module(prefix + 'drive/explorer/runner.ts');
      const { requestToConfig } = await upstream.module(prefix + 'drive/config.ts');
      const { ExploreRequestSchema } = await upstream.module(
        'tracer-webapp/packages/shared/src/index.ts'
      );
      const request = ExploreRequestSchema.parse({
        profileId: newEntityId(),
        entryUrl: page.url(),
        allowedOrigins: [origin],
        maxActions: input.maxActions ?? 20,
        maxDurationMs: input.durationMs,
        allowSubmit: false,
        forms: { enabled: false },
        capturePages: true
      });
      const cfg = requestToConfig(request);
      cfg.captureDir = join(directory, 'drive');
      const result = await runExploration({
        page,
        cfg,
        shouldStop: () => abort.signal.aborted,
        waitForPageRecording: (child) => popups.waitFor(child)
      });
      await jsonFile(join(directory, 'exploration.json'), result);
    } else if (input.durationMs) {
      await delay(input.durationMs, undefined, { signal: abort.signal }).catch((error) => {
        if (!abort.signal.aborted) throw error;
      });
    } else if (!abort.signal.aborted) {
      // Initial page/snapshot attachment can finish after the user has already stopped.
      await new Promise((resolve) =>
        abort.signal.addEventListener('abort', resolve, { once: true })
      );
    }
    if (invalid) throw invalid;
    // A recording the user stopped keeps what it lawfully recorded while the page stayed in scope.
    // Its authorization was current throughout and is checked again whenever the task is used. An
    // activation that ended revoked the call, and an interrupted exploration is not a result.
    if (signal.aborted && input.mode !== 'explore') {
      stopped = true;
      if (call.revoked?.()) signal.throwIfAborted();
      if (!inScope()) throw Error('appweave_browser_origin_changed');
    } else await check();
  } finally {
    clearInterval(heartbeat);
    signal.removeEventListener('abort', stop);
    await popups.stop();
    for (const trigger of triggers) await trigger.dispose();
    for (const session of sessions.values()) {
      try {
        await session.stopRecording();
      } finally {
        await session.cdpSession.detach().catch(() => {});
      }
    }
  }
  if (!stopped) await check();
  const selection = { source: 'custom', resolvedCategories: [] };
  const segments = {
    segments: [],
    totalDurationMs: 0,
    totalEventCount: 0,
    dataLossOccurred: false
  };
  await jsonFile(join(directory, 'trace-category-selection.json'), selection);
  await jsonFile(join(directory, 'segments.json'), segments);
  const profiles = [];
  for (const session of sessions.values()) {
    profiles.push(
      await finalizePageSession(
        session,
        {
          targetHint: '',
          targetUrl: '',
          captureAfter: !session.page.isClosed() && new URL(session.page.url()).origin === origin
        },
        new Date().toISOString(),
        [],
        selection,
        directory,
        [],
        join(directory, 'segments.json'),
        join(directory, 'segments.json'),
        segments,
        segments
      )
    );
  }
  if (!stopped) await check();
  return {
    origin,
    profiles: profiles.map((p) => ({
      traceId: p.traceId,
      profileId: p.profileId,
      traceDirectory: p.traceDir.slice(directory.length + 1),
      networkEventCount: p.networkEventCount,
      interactionCount: p.interactionCount
    })),
    failures,
    performanceTrace: 'not_collected_browser_wide_trace_requires_separate_scope',
    initialPopupNetwork: 'unknown_events_excluded_until_page_scope_is_known',
    ...(stopped ? { stoppedEarly: true } : {})
  };
}
