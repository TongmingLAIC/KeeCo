/**
 * Playwright provider — implements the WP02 Provider port for the
 * browser family on an isolated, pinned Chromium.
 *
 * Session model: one live browser session per resource. `open` on a resource
 * that already has a session is a RESTART (generation+1 upstream): the old
 * session is disposed first, so its element refs and revisions die with it.
 * Envelope validation at act/observe time checks the binding's activation
 * generation against the generation the service recorded after provision —
 * an envelope from a replaced activation refuses as a replaced target, and
 * stale element refs fail resolution organically anyway.
 *
 * Attach mode: `launchMode: 'attach'` connects to a
 * HOST-REGISTERED CDP endpoint (config), creates one owned tab in that
 * browser, and never egress-filters or traces the shared context. Closing an
 * attached session detaches (our tab + disconnect); the user's browser
 * process and their other tabs survive.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch as osArch, platform as osPlatform } from 'node:os';
import { join } from 'node:path';
import type { CDPSession, Download, Page } from 'playwright';
import { newEntityId } from '@keeco/ids';
import {
  BROWSER_FRAME_MAX_EDGE_PX,
  browserViewportSchema,
  type BrowserViewport,
  type HumanDragAction,
  interactionError,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  semanticActionKindSchema,
  type ActionReceipt,
  type CloseReceipt,
  type Observation,
  type ProviderCapabilities,
  type ResourceBinding,
  type WaitRequest
} from '@keeco/interaction-contracts';
import type {
  BrowserDriverProvider,
  DownloadOutcome,
  ObserveRequest,
  OwnedAttachmentPort,
  TrustedExecutionEnvelope,
  TrustedResourceSpec,
  ValidatedAction,
  WaitResult
} from '@keeco/interaction-runtime';
import { buildObservation } from './observe.js';
import { executeAction, executeWait, locateElement } from './actions.js';
import { attachRegisteredBrowser, resolveAttachEndpoint, type AttachOptions } from './attach.js';
import {
  launchIsolatedBrowser,
  minimizeHeadlessWindow,
  type BrowserSession,
  type LaunchOptions
} from './launch.js';
import { HeldBrowserDrag } from './human-drag.js';
import { openNativeBrowser } from './native.js';
import { BrowserPages } from './pages.js';
import { TargetRegistry } from './targets.js';
import { DiagnosticsCollector } from './diagnostics.js';
import { stageDownload, stageUpload } from './files.js';
import {
  startScreencast,
  type CaptureInput,
  type ScreencastCapture,
  type ScreencastHandle
} from './screencast.js';

export const PLAYWRIGHT_PROVIDER_ID = 'playwright';
const FALLBACK_PROVIDER_VERSION = '1.64.0';
const READ_BUDGET_CHARS = 24_000;

/** The pinned driver version this build actually linked (not `latest`). */
export function pinnedPlaywrightVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('playwright/package.json') as { version?: string };
    if (pkg.version && /^\d+\.\d+\.\d+/.test(pkg.version)) return pkg.version;
  } catch {
    // Fall through to the recorded pin.
  }
  return FALLBACK_PROVIDER_VERSION;
}

export interface PlaywrightProviderOptions {
  readonly nativeBrowser?: import('@keeco/contracts').NativeBrowserPort;
  readonly launch: LaunchOptions;
  readonly attachments: OwnedAttachmentPort;
  /** Host-registered attach endpoints; empty/omitted = attach off. */
  readonly attach?: AttachOptions;
}

interface DriverSession {
  readonly session: BrowserSession;
  readonly temporary: boolean;
  readonly pages: BrowserPages;
  readonly completeDownloads: WeakSet<Download>;
  humanDrag?: HeldBrowserDrag;
  rebindCast?: () => void;
  readonly registry: TargetRegistry;
  readonly diagnostics: DiagnosticsCollector;
  /** Activation binding the service recorded after provision. */
  binding: { activationId: string; generation: number } | null;
  /** Revision of the last successful observation for this session. */
  lastObservationRevision: number;
  readonly downloadQueue: Download[];
  /** Only observations minted for this resource can supply agent coordinates. */
  readonly inputObservations: Map<string, number>;
  viewportCdp?: Promise<CDPSession>;
  wheelAnchor?: { x: number; y: number; page: Page; transform: number; fence: number };
  screencast?: ScreencastHandle;
  readonly inFlightCaptures: Set<Promise<void>>;
  activeInputs: number;
  viewport?: BrowserViewport;
  requestedViewport?: BrowserViewport;
  resizing?: { page: Page; done: Promise<void> };
}

/** Live-session lifecycle the frame source subscribes to. */
import type { SessionChange } from '@keeco/interaction-contracts';
export type { SessionChange };

export class PlaywrightProvider implements BrowserDriverProvider {
  private readonly sessions = new Map<string, DriverSession>();
  private readonly described: Omit<ProviderCapabilities, 'available' | 'availabilityReason'>;
  private readonly sessionListeners = new Set<(change: SessionChange) => void>();

  constructor(private readonly options: PlaywrightProviderOptions) {
    this.described = {
      protocolVersion: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
      providerId: PLAYWRIGHT_PROVIDER_ID,
      providerVersion: pinnedPlaywrightVersion(),
      surfaceKinds: ['web'],
      observationModes: ['dom', 'image'],
      actions: [...semanticActionKindSchema.options],
      executionModes: ['foreground'],
      backgroundActions: [],
      viewTransports: ['cdp-screencast'],
      fileTransfer: { download: true, upload: true },
      inputModalities: ['mouse', 'keyboard'],
      platform: {
        os: osPlatform() === 'darwin' ? 'macos' : osPlatform() === 'win32' ? 'windows' : 'linux',
        arch: osArch() === 'arm64' ? 'arm64' : 'x64'
      },
      // An owned headless browser needs no OS permission grants.
      permissionStates: [{ permission: 'screen_capture', state: 'not_applicable' }]
    };
  }

  async describe(): Promise<ProviderCapabilities> {
    const available =
      !!this.options.nativeBrowser ||
      existsSync((await import('playwright')).chromium.executablePath());
    return {
      ...this.described,
      available,
      ...(available
        ? {}
        : { availabilityReason: '浏览器运行环境尚未安装，请在当前主机安装 Chromium 后重试。' })
    };
  }

  async open(
    spec: TrustedResourceSpec,
    signal: AbortSignal
  ): Promise<{ binding: ResourceBinding; handleRef: string }> {
    if (spec.providerId !== PLAYWRIGHT_PROVIDER_ID)
      throw new Error(
        `capability_unavailable: 此提供方服务于 ${PLAYWRIGHT_PROVIDER_ID}，而不是 ${spec.providerId}`
      );
    if (spec.kind !== 'browser')
      throw new Error('capability_unavailable: 此提供方仅服务于浏览器资源');
    if (spec.providerVersion !== pinnedPlaywrightVersion())
      throw new Error(
        `capability_unavailable: 固定版本 ${pinnedPlaywrightVersion()} 与请求的 ${spec.providerVersion} 不匹配`
      );
    // Restart semantics: an existing session for this resource dies first.
    // The map entry goes BEFORE dispose so the page-close event the disposal
    // itself fires is swallowed by the sessionGone guard below (one stopped
    // emission, one teardown — not two).
    const existing = this.sessions.get(spec.resourceId);
    if (existing) {
      this.sessions.delete(spec.resourceId);
      await existing.humanDrag?.cancel();
      await existing.session.dispose();
      existing.registry.dispose();
      this.emitSessionChange({ resourceId: spec.resourceId, kind: 'stopped' });
    }
    let session: BrowserSession;
    let handleRef: string;
    let diagnosticsScope: { onlyPage?: import('playwright').Page } | undefined;
    const launch = spec.temporary
      ? { ...this.options.launch, devServices: [], headless: true }
      : this.options.launch;
    if (spec.launchMode === 'attach') {
      if (spec.temporary) throw new Error('temporary_browser_requires_isolation');
      // §10.3 + WP12 step 1: host-registered or enterprise-overlay endpoints
      // — the server resolved either into this trusted spec, and a ref is all
      // anyone upstream can quote. An enterprise spec carries the URL the
      // service looked up at open (membership was the entitlement there);
      // otherwise the config registry resolves the ref as before.
      const endpoint =
        spec.attachEndpointUrl !== undefined
          ? { ref: spec.attachEndpointRef ?? '', url: spec.attachEndpointUrl }
          : resolveAttachEndpoint(spec.attachEndpointRef ?? '', this.options.attach?.endpoints);
      if (!endpoint)
        throw new Error(
          `capability_unavailable: 附加端点引用未在此主机注册：${spec.attachEndpointRef ?? '(none)'}`
        );
      session = await attachRegisteredBrowser({
        resourceId: spec.resourceId,
        activationId: newEntityId(),
        endpoint,
        signal,
        timeoutMs:
          this.options.attach?.connectTimeoutMs ?? this.options.launch.closeTimeoutMs ?? 30_000
      });
      handleRef = `playwright-attach:${spec.resourceId}`;
      diagnosticsScope = { onlyPage: session.page };
    } else if (this.options.nativeBrowser) {
      session = await openNativeBrowser({
        resourceId: spec.resourceId,
        activationId: newEntityId(),
        host: this.options.nativeBrowser,
        options: launch,
        signal
      });
      handleRef = `electron:${spec.resourceId}`;
    } else {
      session = await launchIsolatedBrowser({
        resourceId: spec.resourceId,
        activationId: newEntityId(),
        options: launch,
        signal
      });
      handleRef = `playwright:${spec.resourceId}`;
    }
    const registry = new TargetRegistry(
      session.page,
      () => {
        void driver.humanDrag?.cancel();
        // A popup or subframe can change the input revision without repainting
        // the streamed page. Publish current pixels even on a static document.
        void driver.screencast?.refresh?.().catch(() => undefined);
      },
      !diagnosticsScope
    );
    const pages = new BrowserPages(
      registry,
      !diagnosticsScope,
      () => {
        if (this.sessions.get(spec.resourceId) !== driver) return;
        void session.native?.select(registry.page).catch(() => {});
        void driver.humanDrag?.cancel();
        driver.lastObservationRevision = 0;
        const previousCdp = driver.viewportCdp;
        delete driver.viewportCdp;
        const viewport = driver.requestedViewport;
        delete driver.viewport;
        driver.rebindCast?.();
        void previousCdp?.then((cdp) => cdp.detach()).catch(() => {});
        if (viewport && driver.binding)
          void this.resizeViewport(
            {
              ...driver.binding,
              resourceId: spec.resourceId,
              nodeId: spec.nodeId,
              providerId: spec.providerId,
              providerVersion: spec.providerVersion
            },
            viewport
          ).catch(() => {});
      },
      () => sessionGone(),
      session.backgroundWindows,
      session.native?.audible
    );
    const diagnostics = new DiagnosticsCollector(session.context, diagnosticsScope);
    const driver: DriverSession = {
      session,
      temporary: spec.temporary === true,
      pages,
      completeDownloads: new WeakSet(),
      registry,
      diagnostics,
      binding: null,
      lastObservationRevision: 0,
      inputObservations: new Map(),
      inFlightCaptures: new Set(),
      activeInputs: 0,
      downloadQueue: []
    };
    session.context.on('download', (download) => {
      // Attached sessions share the user's context: queue only downloads
      // belonging to the tab this resource created (their tabs are not ours).
      if (diagnosticsScope && download.page() !== diagnosticsScope.onlyPage) return;
      driver.downloadQueue.push(download);
      void download
        .failure()
        .then((reason) => {
          if (reason === null) driver.completeDownloads.add(download);
        })
        .catch(() => {});
    });
    // Unexpected-death wiring: when OUR tab is closed or the
    // browser/context under it vanishes, the session dies NOW — element refs
    // and revisions are invalid, the frame source hears 'stopped', and
    // every later call refuses honestly instead of driving a dead target.
    // Normal close()/restart paths delete the map entry first, so this guard
    // never double-emits on our own disposal.
    const sessionGone = (): void => {
      if (this.sessions.get(spec.resourceId) !== driver) return;
      this.sessions.delete(spec.resourceId);
      void driver.humanDrag?.cancel();
      driver.registry.dispose();
      this.emitSessionChange({ resourceId: spec.resourceId, kind: 'stopped' });
      // Best-effort teardown of our side only: for an attached session this is
      // at most a page.close no-op plus the CDP disconnect; the host browser,
      // profile and the user's tabs are never touched by this path.
      void driver.session.dispose().catch(() => undefined);
    };
    session.context.on('close', sessionGone);
    this.sessions.set(spec.resourceId, driver);
    this.emitSessionChange({ resourceId: spec.resourceId, kind: 'started' });
    // The store owns the authoritative binding; this schema-valid placeholder
    // is replaced by noteBinding the moment provision records the activation.
    return {
      binding: {
        resourceId: spec.resourceId,
        activationId: newEntityId(),
        generation: 1,
        nodeId: spec.nodeId,
        providerId: spec.providerId,
        providerVersion: spec.providerVersion
      },
      handleRef
    };
  }

  /** Host-registered attach refs; models quote these, never URLs. */
  registeredAttachRefs(): string[] {
    return (this.options.attach?.endpoints ?? []).map((endpoint) => endpoint.ref);
  }

  async nativePresentation(binding: ResourceBinding, interactive: boolean, expiresAt: number) {
    const driver = this.sessions.get(binding.resourceId);
    if (!driver?.session.native) return null;
    this.requireSession(binding);
    if (interactive) {
      delete driver.requestedViewport;
      delete driver.viewport;
    }
    await driver.session.native.select(driver.registry.page);
    return driver.session.native.grant(interactive, expiresAt);
  }

  async inhibitNative(resourceId: string): Promise<void> {
    await this.sessions.get(resourceId)?.session.native?.inhibit();
  }

  noteBinding(resourceId: string, binding: { activationId: string; generation: number }): void {
    const driver = this.sessions.get(resourceId);
    if (driver) driver.binding = { ...binding };
  }

  surfaceRevision(resourceId: string): number | null {
    const driver = this.sessions.get(resourceId);
    // Includes subframe topology changes as well as geometry and selection changes.
    return driver ? driver.registry.revision : null;
  }

  transformRevision(resourceId: string) {
    return this.sessions.get(resourceId)?.registry.transformRevision ?? null;
  }

  async observe(
    binding: ResourceBinding,
    request: ObserveRequest,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<Observation> {
    const driver = this.requireSession(binding);
    this.checkBinding(driver, envelope);
    signal.throwIfAborted();
    const page = driver.registry.page;
    const activity = envelope.initiator
      ? undefined
      : driver.pages.activity('observe', envelope.fence);
    const observedTransform = driver.registry.transformRevision;
    const dialogObservation = (): Observation => {
      const dialog = driver.pages.tabs().find((tab) => tab.active)?.dialog;
      if (!dialog) throw Error('target_changed: 对话框已关闭');
      return {
        observationId: dialog.target.observationId,
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        generation: binding.generation,
        capturedAt: new Date().toISOString(),
        revision: dialog.target.revision,
        targetRef: dialog.target.targetRef,
        truncated: false,
        parts: [
          {
            mode: 'dom',
            frameRef: dialog.target.targetRef,
            nodes: [
              {
                ref: dialog.target.targetRef,
                role: 'dialog',
                name: dialog.message.slice(0, 1000),
                actionable: true
              }
            ],
            truncated: dialog.message.length > 1000
          }
        ]
      };
    };
    const observation = await driver.pages
      .untilDialog(
        page,
        () =>
          buildObservation({
            page: driver.registry.page,
            includeLinks: driver.temporary,
            registry: driver.registry,
            request,
            envelope,
            deps: { attachments: this.options.attachments }
          }),
        dialogObservation
      )
      .finally(activity?.finish);
    if (page !== driver.registry.page) throw Error('target_changed: 页面已切换，请重新观察');
    if (envelope.initiator === 'human' && !driver.pages.blocked)
      void driver.screencast?.refresh?.(true).catch(() => {});
    if (!driver.pages.blocked && observedTransform === driver.registry.transformRevision) {
      driver.inputObservations.set(observation.observationId, observedTransform);
      if (driver.inputObservations.size > 128)
        driver.inputObservations.delete(driver.inputObservations.keys().next().value!);
    }
    driver.lastObservationRevision = Math.max(driver.lastObservationRevision, observation.revision);
    return observation;
  }

  async cancelHumanDrag(resourceId: string) {
    await this.sessions.get(resourceId)?.humanDrag?.cancel();
  }

  async humanDrag(
    action: HumanDragAction,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<ActionReceipt> {
    const driver = this.requireSession(envelope.binding);
    this.checkBinding(driver, envelope);
    const page = driver.registry.page;
    const current = () =>
      this.sessions.get(envelope.binding.resourceId) === driver &&
      driver.registry.page === page &&
      !page.isClosed() &&
      !driver.pages.blocked &&
      driver.registry.transformRevision === action.transformRevision &&
      driver.registry.revision === action.target.revision;
    const { key, phase } = action.stream;
    delete driver.wheelAnchor;
    let held = driver.humanDrag;
    let capture: CaptureInput | undefined;
    if (envelope.initiator !== 'human') throw Error('not_controller: 需要人工输入');
    if (phase === 'start') {
      if (
        !current() ||
        driver.inputObservations.get(action.target.observationId) !== action.transformRevision
      )
        throw Error('observation_stale: 拖拽帧已变化');
      await held?.cancel();
      signal.throwIfAborted();
      const cdp = await page.context().newCDPSession(page);
      capture = this.beginDriverInput(driver);
      held = new HeldBrowserDrag(
        cdp,
        key,
        envelope.leaseId,
        envelope.fence,
        action.from,
        current,
        (afterRelease) => {
          capture?.finish(!afterRelease);
          if (driver.humanDrag === held) delete driver.humanDrag;
        }
      );
      driver.humanDrag = held;
    }
    if (
      !held ||
      held.key !== key ||
      held.leaseId !== envelope.leaseId ||
      held.fence !== envelope.fence
    )
      throw Error('target_changed: 拖拽已不再活跃');
    try {
      signal.throwIfAborted();
      const gesture = held;
      if (phase === 'cancel') await gesture.cancel();
      else
        await driver.pages.untilDialog(
          page,
          async () => {
            if (phase === 'start') {
              await capture?.ready;
              signal.throwIfAborted();
              await gesture.press();
            }
            await gesture.move(action.to);
            if (phase === 'end') await gesture.end();
          },
          () => {
            void gesture.cancel();
          }
        );
      return {
        operationId: envelope.operationId,
        execution: 'completed',
        effect: 'possible',
        verification: 'not_checked',
        attachmentIds: []
      };
    } catch (error) {
      await held.cancel();
      throw error;
    }
  }

  async act(
    validated: ValidatedAction,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<ActionReceipt> {
    // Pre-flight refusals are receipts, not throws: the action never reached
    // a browser, so the effect is honestly 'none' and the operation settles
    // through the ledger. A THROWN error stays reserved for the crash window
    // the recovery scan owns — mid-execution driver failures inside
    // executeAction already return outcomes instead of throwing.
    const driver = this.sessions.get(envelope.binding.resourceId);
    if (!driver)
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        `no live browser session for resource ${envelope.binding.resourceId} — the tab was closed or the host browser went away; re-open the resource`
      );
    if (
      driver.binding &&
      (driver.binding.activationId !== envelope.binding.activationId ||
        driver.binding.generation !== envelope.binding.generation)
    )
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        'binding belongs to a replaced activation; reobserve on the new one'
      );
    if (envelope.initiator !== 'human') await driver.session.native?.suspendInput();
    await driver.humanDrag?.cancel();
    const action = validated.action;
    const previousWheel = driver.wheelAnchor;
    delete driver.wheelAnchor;
    if (action.kind === 'respond_dialog' || action.kind === 'switch_page') {
      try {
        if (await driver.pages.apply(action)) {
          if (action.kind === 'respond_dialog' && driver.requestedViewport)
            void this.resizeViewport(envelope.binding, driver.requestedViewport).catch(() => {});
          return {
            operationId: envelope.operationId,
            execution: 'completed',
            effect: 'confirmed',
            verification: 'passed',
            attachmentIds: []
          };
        }
      } catch {
        /* The page or dialog can close while Chromium answers. */
      }
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        'Page or dialog changed; refresh browser.tabs'
      );
    }
    if (driver.pages.blocked)
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        'Native dialog pending; inspect browser.tabs'
      );
    const coordinate =
      action.kind === 'pointer' ||
      action.kind === 'drag' ||
      (action.kind === 'scroll' && !!action.at);
    if (
      coordinate &&
      !envelope.initiator &&
      driver.inputObservations.get(action.target.observationId) !==
        driver.registry.transformRevision
    )
      return refusedReceipt(
        envelope.operationId,
        'observation_stale',
        'Coordinates belong to another page or transform; reobserve'
      );
    if (
      !coordinate &&
      envelope.expected !== undefined &&
      envelope.expected.revision !== driver.lastObservationRevision
    ) {
      return refusedReceipt(
        envelope.operationId,
        'observation_stale',
        'a newer observation exists; reobserve'
      );
    }
    const activity = envelope.initiator
      ? undefined
      : driver.pages.activity(
          action.kind === 'drag'
            ? 'drag'
            : action.kind === 'scroll'
              ? 'scroll'
              : action.kind === 'activate' || action.kind === 'pointer'
                ? 'click'
                : 'type',
          envelope.fence
        );
    const page = driver.registry.page;
    const selectionSignal = driver.pages.selectionSignal;
    const modal = new AbortController();
    const actionSignal = AbortSignal.any([signal, selectionSignal, modal.signal]);
    const capture = this.beginDriverInput(driver, action.kind === 'scroll' ? 'scroll' : undefined);
    const outcome = await driver.pages
      .untilDialog(
        page,
        async () => {
          await capture?.ready;
          if (modal.signal.aborted) {
            return {
              error: interactionError('target_changed', 'native dialog opened before input', false),
              effectHappened: false
            };
          }
          if (!signal.aborted && (selectionSignal.aborted || driver.registry.page !== page)) {
            return {
              error: interactionError('target_changed', 'page switched before input', false),
              effectHappened: false
            };
          }
          const at = action.kind === 'scroll' && action.at;
          const transform = driver.registry.transformRevision;
          const result = await executeAction({
            registry: driver.registry,
            action,
            wheelAtPointer: Boolean(
              at &&
              previousWheel &&
              previousWheel.page === page &&
              previousWheel.fence === envelope.fence &&
              previousWheel.transform === transform &&
              previousWheel.x === at.x &&
              previousWheel.y === at.y
            ),
            operationId: envelope.operationId,
            point: activity?.point,
            currentObservationRevision: driver.lastObservationRevision,
            signal: actionSignal
          });
          if (at && 'receipt' in result && !actionSignal.aborted) {
            driver.wheelAnchor = { x: at.x, y: at.y, page, transform, fence: envelope.fence };
          }
          return result;
        },
        () => {
          modal.abort();
          return {
            receipt: {
              operationId: envelope.operationId,
              execution: 'completed',
              effect: 'possible',
              verification: 'not_checked',
              attachmentIds: []
            } satisfies ActionReceipt
          };
        }
      )
      .finally(() => {
        capture?.finish();
        activity?.finish();
      });
    if ('receipt' in outcome) return outcome.receipt;
    // A popup opened by an activate click can fire before locator.click()'s CDP
    // ack returns, aborting selectionSignal even though the click succeeded.
    if (
      action.kind === 'activate' &&
      outcome.effectHappened &&
      outcome.aborted &&
      !signal.aborted &&
      !modal.signal.aborted &&
      driver.pages.isPopupFrom(selectionSignal, page)
    ) {
      return {
        operationId: envelope.operationId,
        execution: 'completed',
        effect: 'possible',
        verification: 'not_checked',
        attachmentIds: []
      };
    }
    return {
      operationId: envelope.operationId,
      execution: 'rejected',
      effect: outcome.effectHappened ? 'possible' : 'none',
      verification: 'not_checked',
      attachmentIds: [],
      errorCode: outcome.error.code,
      errorDetail: outcome.error.message
    };
  }

  async wait(
    binding: ResourceBinding,
    request: WaitRequest,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<WaitResult> {
    const driver = this.requireSession(binding);
    this.checkBinding(driver, envelope);
    const page = driver.registry.page;
    const activity = envelope.initiator ? undefined : driver.pages.activity('wait', envelope.fence);
    const initialRevision = driver.registry.revision;
    let absent = false;
    const selection = driver.pages.selectionSignal;
    return driver.pages
      .untilDialog<WaitResult>(
        page,
        () =>
          executeWait(page, request, {
            current: () =>
              !signal.aborted &&
              !selection.aborted &&
              this.sessions.get(binding.resourceId) === driver &&
              driver.registry.page === page &&
              !driver.pages.blocked &&
              (!request.target ||
                (request.target.revision === initialRevision &&
                  driver.registry.revision === initialRevision)),
            networkQuiet: () => driver.diagnostics.inflight(page),
            completedDownload: () =>
              driver.downloadQueue.some(
                (d) => d.page() === page && driver.completeDownloads.has(d)
              ),
            targetAbsent: () => absent,
            locate: async () => {
              absent = false;
              if (!request.target) return null;
              const resolution = driver.registry.resolve(
                request.target,
                driver.lastObservationRevision
              );
              if (!resolution.resolved) return null;
              const result = await locateElement(resolution);
              absent = 'miss' in result;
              return 'locator' in result ? result.locator : null;
            }
          }),
        () => ({ condition: request.condition, outcome: 'cancelled' })
      )
      .finally(activity?.finish);
  }

  async navigate(
    binding: ResourceBinding,
    url: string,
    options?: { timeoutMs?: number; waitUntil?: 'commit' }
  ): Promise<{ url: string; revision: number }> {
    const driver = this.requireSession(binding);
    await driver.humanDrag?.cancel();
    const page = driver.registry.page;
    if (driver.pages.blocked) throw Error('native_dialog_pending');
    const response = await driver.pages.untilDialog(
      page,
      () =>
        page.goto(url, {
          waitUntil: options?.waitUntil ?? 'domcontentloaded',
          timeout: options?.timeoutMs ?? 30_000
        }),
      () => null
    );
    if (page !== driver.registry.page) throw Error('target_changed: 页面已切换');
    if (driver.pages.blocked) return { url: page.url(), revision: driver.registry.revision };
    // Blocked navigations abort with net::ERR_BLOCKED_BY_CLIENT — surface the
    // egress refusal instead of pretending the page loaded.
    if (response === null) {
      const finalUrl = driver.registry.page.url();
      if (finalUrl !== url && finalUrl.startsWith('about:'))
        throw new Error('capability_unavailable: 导航被此资源的出口策略阻止');
    }
    return { url: driver.registry.page.url(), revision: driver.registry.revision };
  }

  async resizeViewport(binding: ResourceBinding, requested: BrowserViewport): Promise<void> {
    const driver = this.requireSession(binding);
    driver.requestedViewport = browserViewportSchema.parse(requested);
    if (driver.pages.blocked) return;
    const page = driver.registry.page;
    // A native dialog can suspend both layout and screenshots. Release the
    // controller lane as soon as it opens so its answer can reach Chromium.
    await driver.pages.untilDialog(
      page,
      async () => {
        if (driver.resizing?.page === page) return driver.resizing.done;
        const done = this.applyViewport(driver, page);
        driver.resizing = { page, done };
        try {
          await done;
        } finally {
          if (driver.resizing?.done === done) delete driver.resizing;
        }
      },
      () => undefined
    );
  }

  private async applyViewport(driver: DriverSession, page: Page): Promise<void> {
    while (driver.registry.page === page && !page.isClosed() && !driver.pages.blocked) {
      const viewport = driver.requestedViewport;
      if (
        !viewport ||
        (driver.viewport?.width === viewport.width &&
          driver.viewport.height === viewport.height &&
          driver.viewport.deviceScaleFactor === viewport.deviceScaleFactor)
      )
        return;
      const cdp = await this.viewportSession(driver);
      if (driver.registry.page !== page || driver.pages.blocked) return;
      await driver.humanDrag?.cancel();
      driver.registry.noteViewportChanged();
      delete driver.viewport;
      try {
        if (driver.session.native) {
          await driver.session.native.resize(viewport.width, viewport.height);
          await page.waitForFunction(
            ({ width, height }) => innerWidth === width && innerHeight === height,
            viewport,
            { timeout: 5000 }
          );
          if (driver.registry.page === page) driver.viewport = viewport;
          continue;
        }
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        // Playwright restores the native window while updating its cached viewport.
        if (driver.session.backgroundWindows) await minimizeHeadlessWindow(cdp);
        if (driver.registry.page !== page) return;
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: Math.min(
            viewport.deviceScaleFactor,
            BROWSER_FRAME_MAX_EDGE_PX / Math.max(viewport.width, viewport.height)
          ),
          mobile: false
        });
        if (driver.registry.page === page) driver.viewport = viewport;
      } finally {
        if (driver.registry.page === page) {
          driver.registry.noteViewportChanged();
          void driver.screencast?.refresh?.().catch(() => {});
        }
      }
    }
  }

  async navigationInfo(binding: ResourceBinding) {
    const driver = this.requireSession(binding);
    await driver.pages.refreshMedia();
    const page = driver.registry.page;
    const modalInfo = () => {
      const tabs = driver.pages.tabs();
      const current = tabs.find((tab) => tab.active);
      return {
        url: driver.registry.page.url(),
        title: current?.title ?? '',
        canGoBack: false,
        canGoForward: false,
        tabs
      };
    };
    return driver.pages.untilDialog(
      page,
      async () => {
        const cdp = await this.viewportSession(driver);
        const history = await cdp.send('Page.getNavigationHistory').catch((error) => {
          if (driver.registry.page !== page) return null;
          throw error;
        });
        if (!history || driver.registry.page !== page) return modalInfo();
        const current = history.entries[history.currentIndex];
        return {
          url: current?.url ?? page.url(),
          title: current?.title ?? '',
          canGoBack: history.currentIndex > 0,
          canGoForward: history.currentIndex < history.entries.length - 1,
          tabs: driver.pages.tabs()
        };
      },
      modalInfo
    );
  }

  async navigateHistory(binding: ResourceBinding, command: 'back' | 'forward' | 'reload') {
    const driver = this.requireSession(binding);
    await driver.humanDrag?.cancel();
    const page = driver.registry.page;
    if (driver.pages.blocked) throw Error('native_dialog_pending');
    const options = { waitUntil: 'domcontentloaded' as const, timeout: 30_000 };
    await driver.pages.untilDialog(
      page,
      async () => {
        if (command === 'back') await page.goBack(options);
        else if (command === 'forward') await page.goForward(options);
        else await page.reload(options);
      },
      () => undefined
    );
  }

  async tabs(binding: ResourceBinding) {
    return this.requireSession(binding).pages.tabs();
  }

  async read(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    budgetChars = READ_BUDGET_CHARS
  ): Promise<{ text: string; truncated: boolean; revision: number; title: string; url: string }> {
    const driver = this.requireSession(binding);
    const page = driver.registry.page;
    const activity = envelope.initiator ? undefined : driver.pages.activity('read', envelope.fence);
    const snapshot = await driver.pages
      .untilDialog(
        page,
        async () => {
          const [text, title] = await Promise.all([
            page.locator('body').ariaSnapshot(),
            page.title()
          ]);
          return { text, title: title.slice(0, 200), url: page.url() };
        },
        () => {
          const tab = driver.pages.tabs().find((entry) => entry.active);
          return { text: tab?.dialog?.message ?? '', title: tab?.title ?? '', url: page.url() };
        }
      )
      .finally(activity?.finish);
    if (page !== driver.registry.page) throw Error('target_changed: 页面已切换');
    return {
      title: snapshot.title,
      url: snapshot.url,
      text: snapshot.text.slice(0, budgetChars),
      truncated: snapshot.text.length > budgetChars,
      revision: driver.registry.revision
    };
  }

  async collectDeliveries(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope
  ): Promise<DownloadOutcome[]> {
    const driver = this.requireSession(binding);
    // A click that started a download can settle its event just after the
    // action receipt: give an empty queue a short bounded grace for the
    // in-flight event, then report exactly what exists — never block long.
    if (driver.downloadQueue.length === 0) await graceForFirstDownload(driver, 250);
    const results: DownloadOutcome[] = [];
    const keep: Download[] = [];
    // stageDownload bounded-waits for settle and refuses pending downloads —
    // an incomplete download is never delivered as an artifact.
    for (const download of driver.downloadQueue) {
      const outcome = await stageDownload({
        download,
        ownerSubjectId: envelope.subjectId,
        runId: envelope.runId,
        attachments: this.options.attachments
      });
      if (outcome.outcome === 'pending') {
        keep.push(download);
        continue;
      }
      results.push(outcome);
    }
    driver.downloadQueue.length = 0;
    driver.downloadQueue.push(...keep);
    return results;
  }

  async uploadFromAttachment(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    input: { attachmentId: string; targetRef: string; observationRevision: number }
  ): Promise<void | ReturnType<typeof interactionError>> {
    const driver = this.requireSession(binding);
    this.checkBinding(driver, envelope);
    const resolution = driver.registry.resolve(
      {
        observationId: newEntityId(),
        targetRef: input.targetRef,
        revision: input.observationRevision
      },
      driver.lastObservationRevision
    );
    if (!resolution.resolved) return resolution.error;
    const located = await locateElement(resolution);
    if ('error' in located) return located.error;
    if (!('locator' in located))
      return interactionError('target_changed', 'upload target no longer resolves uniquely', false);
    const locator = located.locator;
    if (
      (await locator.getAttribute('type'))?.toLowerCase() !== 'file' ||
      !(await locator.isEnabled())
    )
      return interactionError(
        'capability_unavailable',
        'target is not an enabled file input',
        false
      );
    return stageUpload(
      {
        attachmentId: input.attachmentId,
        asSubjectId: envelope.subjectId,
        attachments: this.options.attachments
      },
      async (path) => {
        await locator.setInputFiles(path);
      }
    );
  }

  async diagnostics(binding: ResourceBinding): Promise<{ console: unknown[]; network: unknown[] }> {
    const driver = this.requireSession(binding);
    const snapshot = driver.diagnostics.snapshot();
    return { console: [...snapshot.console], network: [...snapshot.network] };
  }

  async close(binding: ResourceBinding, reason: string): Promise<CloseReceipt> {
    const driver = this.sessions.get(binding.resourceId);
    if (!driver) {
      return {
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        reason: mapCloseReason(reason),
        cleanedUp: true,
        leftovers: []
      };
    }
    this.sessions.delete(binding.resourceId);
    await driver.humanDrag?.cancel();
    driver.registry.dispose();
    this.emitSessionChange({ resourceId: binding.resourceId, kind: 'stopped' });
    const disposal = await driver.session.dispose();
    const closeReason: CloseReceipt['reason'] = mapCloseReason(reason);
    return {
      resourceId: binding.resourceId,
      activationId: driver.binding?.activationId ?? binding.activationId,
      reason: closeReason,
      cleanedUp: disposal.cleanedUp,
      leftovers: disposal.leftovers.map((leftover) => ({
        kind: leftover.kind === 'process' ? 'process' : 'profile',
        ref: leftover.ref.slice(0, 256),
        note: 'close leftover; resource stays quarantined until cleaned'
      }))
    };
  }

  /** Live driver sessions (diagnostics/cleanup wiring for the service). */
  sessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Host-shutdown disposal: kill EVERY live session's browser process and
   * profile, regardless of resource state. Graceful process exit must not
   * leak Chromium — resource rows in the interaction store keep their open
   * state and expire through the lease TTL / recovery path (§21 semantics),
   * the same as a crash, but with no surviving processes.
   */
  async dispose(): Promise<{ disposed: number; leftovers: number }> {
    const entries = [...this.sessions.entries()];
    this.sessions.clear();
    for (const [resourceId, driver] of entries) {
      driver.registry.dispose();
      this.emitSessionChange({ resourceId, kind: 'stopped' });
    }
    let leftovers = 0;
    await Promise.all(
      entries.map(async ([, driver]) => {
        try {
          await driver.humanDrag?.cancel();
          const disposal = await driver.session.dispose();
          if (!disposal.cleanedUp) leftovers += disposal.leftovers.length;
        } catch {
          leftovers += 1;
        }
      })
    );
    return { disposed: entries.length, leftovers };
  }

  /**
   * Subscribe to live-session lifecycle (start on open, stop on close or
   * restart-with-replacement). The frame source uses this to attach/detach
   * casting without touching provider internals.
   */
  onSessionChange(listener: (change: SessionChange) => void): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  private emitSessionChange(change: SessionChange): void {
    for (const listener of this.sessionListeners) {
      try {
        listener(change);
      } catch {
        // A listener failure never interrupts session lifecycle.
      }
    }
  }

  /**
   * Driver-level screencast attach (§12.1 frame source). Returns null when
   * the resource has no live session — the caller decides whether to retry on
   * the next session-started event. A restart stops the returned handle via
   * the session listener contract; stopping is idempotent.
   */
  async startScreencast(
    resourceId: string,
    onCapture: (capture: ScreencastCapture) => void
  ): Promise<ScreencastHandle | null> {
    const driver = this.sessions.get(resourceId);
    if (!driver) return null;
    let generation = 0;
    let current: ScreencastHandle | undefined;
    let stopped = false;
    const trackCapture = (page: Page, promise: Promise<void>) => {
      let releaseDoc!: () => void;
      const docGone = new Promise<void>((resolve) => {
        releaseDoc = resolve;
      });
      let navSeq = 0;
      const onNav = (frame: unknown) => {
        if (frame === page.mainFrame()) navSeq += 1;
      };
      const onDoc = () => {
        if (navSeq > 0) releaseDoc();
      };
      page.on('framenavigated', onNav);
      page.on('domcontentloaded', onDoc);
      page.once('close', releaseDoc);
      const barrier = Promise.race([
        promise.then(
          () => undefined,
          () => undefined
        ),
        docGone
      ]).finally(() => {
        page.off('framenavigated', onNav);
        page.off('domcontentloaded', onDoc);
        page.off('close', releaseDoc);
        driver.inFlightCaptures.delete(barrier);
      });
      driver.inFlightCaptures.add(barrier);
    };
    const bind = async (version: number) => {
      if (stopped || version !== generation) return;
      const page = driver.registry.page;
      const cdpSession = this.viewportSession(driver);
      const old = current;
      current = undefined;
      await old?.stop();
      if (stopped || version !== generation) return;
      const handle = await startScreencast(
        page,
        {
          cdpSession: await cdpSession,
          surfaceRevision: () => driver.registry.revision,
          deviceScaleFactor: () => driver.viewport?.deviceScaleFactor ?? 1,
          earliestMotionPaint: () =>
            driver.humanDrag && 'profileDir' in driver.session
              ? (driver.humanDrag.firstMoveAt ?? Infinity)
              : undefined,
          inputActive: () => driver.activeInputs > 0,
          onScreenshotPending: (promise) => trackCapture(page, promise)
        },
        (capture) => {
          if (!stopped && version === generation && page === driver.registry.page)
            onCapture({ ...capture, transformRevision: driver.registry.transformRevision });
        }
      );
      if (stopped || version !== generation) await handle.stop();
      else current = handle;
    };
    let binding: Promise<void> = Promise.resolve();
    const rebind = () => {
      const version = ++generation;
      binding = binding
        .catch(() => undefined)
        .then(() => bind(version))
        .catch(() => {
          if (
            !stopped &&
            this.sessions.get(resourceId) === driver &&
            driver.rebindCast === rebind
          ) {
            this.emitSessionChange({ resourceId, kind: 'stopped' });
            this.emitSessionChange({ resourceId, kind: 'started' });
          }
        });
    };
    const stream: ScreencastHandle = {
      beginInput: (kind) => {
        const activeHandle = current;
        const active = activeHandle?.beginInput?.(kind);
        if (active) {
          return {
            ready: active.ready,
            finish: (immediate) => {
              active.finish(immediate);
              if (!stopped && driver.activeInputs === 0 && current !== activeHandle) {
                void stream.refresh?.().catch(() => undefined);
              }
            }
          };
        }
        let boundHandle: ScreencastHandle | undefined;
        let pending: CaptureInput | undefined;
        let finished = false;
        return {
          ready: binding
            .catch(() => undefined)
            .then(async () => {
              if (finished || stopped) return;
              boundHandle = current;
              pending = boundHandle?.beginInput?.(kind);
              await pending?.ready;
            }),
          finish: (immediate) => {
            finished = true;
            pending?.finish(immediate);
            if (
              !stopped &&
              driver.activeInputs === 0 &&
              (!boundHandle || boundHandle !== current)
            ) {
              void stream.refresh?.().catch(() => undefined);
            }
          }
        };
      },
      refresh: async (onlyIfStale) => {
        await binding.catch(() => undefined);
        if (stopped) return;
        await current?.refresh?.(onlyIfStale);
      },
      stop: async () => {
        stopped = true;
        generation += 1;
        if (driver.rebindCast === rebind) delete driver.rebindCast;
        if (driver.screencast === stream) delete driver.screencast;
        await binding.catch(() => undefined);
        await current?.stop();
        current = undefined;
      }
    };
    driver.rebindCast = rebind;
    driver.screencast = stream;
    try {
      const version = ++generation;
      binding = bind(version);
      await binding;
    } catch (error) {
      await stream.stop();
      throw error;
    }
    return stream;
  }

  artifactsDir(resourceId: string): string {
    return join(this.options.launch.rootDir, 'artifacts', resourceId);
  }

  private viewportSession(driver: DriverSession): Promise<CDPSession> {
    const page = driver.registry.page;
    return (driver.viewportCdp ??= page
      .context()
      .newCDPSession(page)
      .catch((error) => {
        if (page === driver.registry.page) delete driver.viewportCdp;
        throw error;
      }));
  }

  /** Trusted desktop composition only. Never exposed as a browser tool or CDP endpoint. */
  async borrowApplicationPage<T>(
    binding: ResourceBinding,
    assertCurrent: () => Promise<void>,
    consume: (page: unknown, check: () => Promise<void>) => Promise<T>,
    workflow?: { fence: number; readOnly: boolean; allowSameOriginPopups?: boolean }
  ): Promise<T> {
    const driver = this.requireSession(binding);
    if (!workflow?.readOnly) await driver.session.native?.suspendInput();
    const page = driver.registry.page;
    const selection = driver.pages.selectionSignal;
    const popupScope = workflow?.allowSameOriginPopups
      ? driver.pages.borrowPopupScope()
      : undefined;
    const check = async () => {
      await assertCurrent();
      if (
        this.sessions.get(binding.resourceId) !== driver ||
        (popupScope
          ? !popupScope.isCurrent()
          : selection.aborted || page !== driver.registry.page) ||
        page.isClosed() ||
        driver.binding?.activationId !== binding.activationId ||
        driver.binding?.generation !== binding.generation
      )
        throw new Error('target_changed: 应用浏览器绑定已过期');
    };
    try {
      await check();
    } catch (error) {
      popupScope?.dispose();
      throw error;
    }
    const activity =
      workflow && driver.pages.activity(workflow.readOnly ? 'read' : 'workflow', workflow.fence);
    const capture = workflow && !workflow.readOnly ? this.beginDriverInput(driver) : undefined;
    delete driver.wheelAnchor;
    try {
      if (capture) {
        await driver.pages.untilDialog(
          page,
          () => capture.ready,
          () => {
            throw Error('native_dialog_pending');
          }
        );
        await check();
      }
      const result = await consume(page, check);
      await check();
      return result;
    } finally {
      popupScope?.dispose();
      delete driver.wheelAnchor;
      capture?.finish();
      activity?.finish();
    }
  }

  private beginDriverInput(driver: DriverSession, kind?: 'scroll'): CaptureInput {
    driver.activeInputs += 1;
    const startStream = driver.screencast;
    const inner = startStream?.beginInput?.(kind);
    let released = false;
    return {
      ready: (async () => {
        await inner?.ready;
        while (driver.inFlightCaptures.size > 0) {
          await Promise.all([...driver.inFlightCaptures]);
        }
      })(),
      finish: (settleImmediately) => {
        if (released) return;
        released = true;
        driver.activeInputs = Math.max(0, driver.activeInputs - 1);
        inner?.finish(settleImmediately);
        if (driver.activeInputs === 0 && (!inner || driver.screencast !== startStream)) {
          void driver.screencast?.refresh?.().catch(() => undefined);
        }
      }
    };
  }

  private requireSession(binding: ResourceBinding): DriverSession {
    const driver = this.sessions.get(binding.resourceId);
    if (!driver) throw new Error(`target_changed: 资源 ${binding.resourceId} 没有活跃的浏览器会话`);
    return driver;
  }

  private checkBinding(driver: DriverSession, envelope: TrustedExecutionEnvelope): void {
    if (
      driver.binding &&
      (driver.binding.activationId !== envelope.binding.activationId ||
        driver.binding.generation !== envelope.binding.generation)
    ) {
      throw new Error('target_changed: 绑定属于已被替换的激活，请在新的激活上重新观察');
    }
  }
}

function refusedReceipt(
  operationId: string,
  code: 'observation_stale' | 'target_changed',
  message: string
): ActionReceipt {
  return {
    operationId,
    execution: 'rejected',
    effect: 'none',
    verification: 'not_checked',
    attachmentIds: [],
    errorCode: code,
    errorDetail: message
  };
}

/** One-shot bounded wait for a download event still in flight (ms). */
function graceForFirstDownload(driver: DriverSession, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    const onDownload = () => done();
    function done(): void {
      clearTimeout(timer);
      driver.session.context.off('download', onDownload);
      resolve();
    }
    driver.session.context.on('download', onDownload);
  });
}

function mapCloseReason(reason: string): CloseReceipt['reason'] {
  if (reason.startsWith('user_stop')) return 'user_stop';
  if (reason.startsWith('idle')) return 'idle_timeout';
  if (reason.startsWith('drain')) return 'drain';
  if (reason.startsWith('revoke')) return 'revoked';
  if (reason.startsWith('host')) return 'host_shutdown';
  return 'error';
}
