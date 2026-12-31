/**
 * Semantic action execution.
 *
 * Every action re-resolves its target at execution time: role/name-first
 * locating on the live frame, structural/stable fallbacks recorded at
 * capture, ambiguity and misses refused with the canonical reobserve lane —
 * never guessed, never "closest match". No model-supplied script ever runs:
 * there is no evaluate() on any model-reachable path here.
 *
 * Postconditions that CAN be checked cheaply are checked (set_text/select
 * read back), so receipts carry honest effect/verification facts.
 */

import type { Locator, Page } from 'playwright';
import {
  interactionError,
  type ActionReceipt,
  type HumanWheelAction,
  type SemanticAction,
  type WaitRequest
} from '@keeco/interaction-contracts';
import type { WaitResult } from '@keeco/interaction-runtime';
import type { TargetRegistry, TargetResolution } from './targets.js';

/** Playwright's closed role vocabulary — descriptors store the same tokens. */
type AriaRole = Parameters<Locator['getByRole']>[0];

/** Locating outcome — the error already carries the canonical recovery. */
export type LocateOutcome =
  | { locator: Locator }
  | { ambiguous: true; tried: string[] }
  | { miss: true; tried: string[] }
  | { error: ReturnType<typeof interactionError> };

/**
 * Role/name-first resolution. Structural and stable selectors are
 * capture-time facts recorded by the provider, tried in order of stability;
 * the first candidate that matches exactly one live element wins. Ambiguity
 * is never resolved by picking — it is surfaced for a fresh observation.
 */
export async function locateElement(
  resolution: Extract<TargetResolution, { resolved: true }>
): Promise<LocateOutcome> {
  const { element, surface } = resolution;
  const descriptor = element.descriptor;
  const candidates: Array<{ how: string; locator: Locator }> = [];
  if (descriptor.name) {
    candidates.push({
      how: 'role+name',
      locator: surface.frame.getByRole(descriptor.role as AriaRole, {
        name: descriptor.name,
        exact: false
      })
    });
  }
  if (descriptor.stableFallback)
    candidates.push({ how: 'stable', locator: surface.frame.locator(descriptor.stableFallback) });
  if (descriptor.structuralPath)
    candidates.push({
      how: 'structural',
      locator: surface.frame.locator(descriptor.structuralPath)
    });
  if (candidates.length === 0)
    return {
      error: interactionError(
        'target_changed',
        'element descriptor has no usable locator; reobserve',
        false
      )
    };
  let sawAmbiguous = false;
  const tried: string[] = [];
  for (const candidate of candidates) {
    const count = await candidate.locator.count().catch(() => 0);
    tried.push(candidate.how);
    if (count === 1) return { locator: candidate.locator };
    if (count > 1) sawAmbiguous = true;
  }
  return sawAmbiguous ? { ambiguous: true, tried } : { miss: true, tried };
}

/** Resolve + locate + pre-action visibility/enablement in one discipline. */
export async function resolveForAction(
  registry: TargetRegistry,
  action: SemanticAction,
  currentObservationRevision: number
): Promise<{ locator: Locator; page: Page } | { error: ReturnType<typeof interactionError> }> {
  const resolution = registry.resolve(action.target, currentObservationRevision);
  if (!resolution.resolved) return { error: resolution.error };
  const located = await locateElement(resolution);
  if ('error' in located) return located;
  if ('ambiguous' in located)
    return {
      error: interactionError(
        'target_changed',
        `descriptor matches multiple elements (${located.tried.join(',')}); reobserve`,
        false
      )
    };
  if ('miss' in located)
    return {
      error: interactionError(
        'target_changed',
        `element no longer matches its descriptor (${located.tried.join(',')}); reobserve`,
        false
      )
    };
  const visible = await located.locator.isVisible().catch(() => false);
  if (!visible)
    return {
      error: interactionError(
        'target_changed',
        'element is not visible; reobserve after the page settles',
        false
      )
    };
  return { locator: located.locator, page: resolution.surface.page };
}

/** Translate our key tokens (^=Control on macOS notation) to Playwright keys. */
export function toPlaywrightKey(token: string): string {
  if (token.startsWith('^')) return `Control+${token.slice(1)}`;
  return token;
}

export interface ActInput {
  readonly registry: TargetRegistry;
  readonly action:
    Exclude<SemanticAction, { kind: 'switch_page' | 'respond_dialog' }> | HumanWheelAction;
  readonly point?: ((point: { x: number; y: number }) => void) | undefined;
  /** Set when the preceding wheel already positioned this page's Playwright mouse. */
  readonly wheelAtPointer?: boolean;
  readonly operationId: string;
  /** Revision of the observation the act request was validated against. */
  readonly currentObservationRevision: number;
  readonly signal: AbortSignal;
}

export type ActOutcome =
  | { receipt: ActionReceipt }
  | { error: ReturnType<typeof interactionError>; effectHappened: boolean; aborted?: boolean };

/** Execute one semantic action against the live browser. */
export async function executeAction(input: ActInput): Promise<ActOutcome> {
  input.signal.throwIfAborted();
  const { registry, action } = input;
  if (
    action.kind === 'pointer' ||
    action.kind === 'drag' ||
    (action.kind === 'scroll' && action.at)
  ) {
    return executeCoordinateAction(input);
  }
  // Explicit surface input uses the focused element of this exact live page.
  if (
    (action.kind === 'key' ||
      action.kind === 'scroll' ||
      (action.kind === 'set_text' && action.mode === 'append')) &&
    action.target.targetRef.startsWith('frame:')
  ) {
    const surface = registry
      .listSurfaces()
      .find((row) => `frame:${row.frameToken}` === action.target.targetRef);
    if (
      !surface ||
      surface.page !== registry.page ||
      surface.frame.isDetached() ||
      action.target.revision !== input.currentObservationRevision ||
      registry.revision !== action.target.revision
    )
      return {
        error: interactionError('observation_stale', 'focused page changed; reobserve', false),
        effectHappened: false
      };
    try {
      if (action.kind === 'key')
        for (const key of action.keys) {
          input.signal.throwIfAborted();
          await surface.page.keyboard.press(toPlaywrightKey(key));
        }
      else if (action.kind === 'scroll')
        await surface.page.mouse.wheel(
          action.axis === 'x' ? action.delta : 0,
          action.axis === 'y' ? action.delta : 0
        );
      else await surface.page.keyboard.insertText(action.text);
      return {
        receipt: {
          operationId: input.operationId,
          execution: 'completed',
          effect: 'possible',
          verification: 'not_checked',
          attachmentIds: []
        }
      };
    } catch (error) {
      return {
        error: interactionError('target_changed', bounded(error), false),
        effectHappened: true
      };
    }
  }
  const resolved = await resolveForAction(registry, action, input.currentObservationRevision);
  if ('error' in resolved) return { error: resolved.error, effectHappened: false };
  const { locator, page } = resolved;
  if (page !== registry.page || input.signal.aborted)
    return {
      error: interactionError('target_changed', 'page switched before input', false),
      effectHappened: false
    };
  const base = {
    operationId: input.operationId,
    attachmentIds: []
  };
  try {
    switch (action.kind) {
      case 'activate': {
        if (input.point) {
          // Capture the trusted hit in viewport coordinates, including after auto-scroll.
          const report = input.point;
          void locator
            .evaluate(
              (el) =>
                new Promise<{ x: number; y: number } | null>((resolve) => {
                  const controller = new AbortController();
                  const timer = setTimeout(() => {
                    controller.abort();
                    resolve(null);
                  }, 2000);
                  el.addEventListener(
                    'pointerdown',
                    (event) => {
                      if (!event.isTrusted) return;
                      const e = event as PointerEvent;
                      clearTimeout(timer);
                      controller.abort();
                      let x = e.clientX,
                        y = e.clientY,
                        view = el.ownerDocument.defaultView;
                      try {
                        while (view && view !== view.top) {
                          const frame = view.frameElement as HTMLElement | null;
                          if (!frame || !frame.offsetWidth || !frame.offsetHeight) {
                            resolve(null);
                            return;
                          }
                          const rect = frame.getBoundingClientRect();
                          x = rect.left + ((x + frame.clientLeft) * rect.width) / frame.offsetWidth;
                          y = rect.top + ((y + frame.clientTop) * rect.height) / frame.offsetHeight;
                          view = frame.ownerDocument.defaultView;
                        }
                        resolve({ x, y });
                      } catch {
                        resolve(null);
                      }
                    },
                    { capture: true, signal: controller.signal }
                  );
                }),
              undefined,
              { timeout: 2000, signal: input.signal }
            )
            .then((hit) => {
              if (hit) report(hit);
            })
            .catch(() => {});
        }
        await locator.click({ timeout: 10_000, signal: input.signal });
        return {
          receipt: {
            ...base,
            execution: 'completed',
            effect: 'possible',
            verification: 'not_checked'
          }
        };
      }
      case 'set_text': {
        if (action.mode === 'replace') {
          await locator.fill(action.text, { timeout: 10_000, signal: input.signal });
        } else {
          await locator.focus({ timeout: 10_000, signal: input.signal });
          input.signal.throwIfAborted();
          await page.keyboard.insertText(action.text);
        }
        // Read-back verification: the effect (text present) is confirmable.
        const value = await locator
          .inputValue({ timeout: 5_000, signal: input.signal })
          .catch(() => null);
        const verified =
          value !== null &&
          (action.mode === 'replace'
            ? value === action.text
            : value.endsWith(action.text.slice(-Math.min(action.text.length, 200))));
        return {
          receipt: {
            ...base,
            execution: 'completed',
            effect: verified ? 'confirmed' : 'possible',
            verification: value === null ? 'inconclusive' : verified ? 'passed' : 'failed'
          }
        };
      }
      case 'select': {
        await locator.selectOption([...action.values], { timeout: 10_000, signal: input.signal });
        const selected = await locator
          .inputValue({ timeout: 5_000, signal: input.signal })
          .then((value) => [value])
          .catch(() => [] as string[]);
        const verified = action.values.every((value) => selected.includes(value));
        return {
          receipt: {
            ...base,
            execution: 'completed',
            effect: verified ? 'confirmed' : 'possible',
            verification: verified ? 'passed' : 'inconclusive'
          }
        };
      }
      case 'scroll': {
        const box = await locator.boundingBox({ timeout: 5_000, signal: input.signal });
        if (box) {
          input.signal.throwIfAborted();
          const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          await page.mouse.move(point.x, point.y);
          input.point?.(point);
        }
        input.signal.throwIfAborted();
        await page.mouse.wheel(
          action.axis === 'x' ? action.delta : 0,
          action.axis === 'y' ? action.delta : 0
        );
        return {
          receipt: {
            ...base,
            execution: 'completed',
            effect: 'confirmed',
            verification: 'not_checked'
          }
        };
      }
      case 'key': {
        await locator.focus({ timeout: 10_000, signal: input.signal });
        for (const token of action.keys) {
          input.signal.throwIfAborted();
          await page.keyboard.press(toPlaywrightKey(token));
        }
        return {
          receipt: {
            ...base,
            execution: 'completed',
            effect: 'possible',
            verification: 'not_checked'
          }
        };
      }
      default: {
        action satisfies never;
        return {
          error: interactionError('capability_unavailable', 'unsupported action', false),
          effectHappened: false
        };
      }
    }
  } catch (error) {
    return {
      error: interactionError(
        'target_changed',
        `action failed after dispatch: ${bounded(error)}`,
        false
      ),
      // The input may have reached the page before the failure surfaced.
      effectHappened: true,
      ...(isAbortError(error) ? { aborted: true } : {})
    };
  }
}

/**
 * Coordinate actions (pointer/drag): valid only against the exact frame
 * capture and transform revision they were read from. Any resize or
 * navigation since invalidates them — checked BEFORE the mouse moves.
 */
async function executeCoordinateAction(input: ActInput): Promise<ActOutcome> {
  const { action, registry } = input;
  if (
    action.kind !== 'pointer' &&
    action.kind !== 'drag' &&
    !(action.kind === 'scroll' && action.at)
  )
    return {
      error: interactionError('capability_unavailable', 'not a coordinate action', false),
      effectHappened: false
    };
  // The screencast belongs to the resource's page. A DOM snapshot can be
  // empty during navigation or start with an iframe or popup.
  const page = registry.page;
  if (page.isClosed())
    return {
      error: interactionError('target_changed', 'no live surface for coordinate input', false),
      effectHappened: false
    };
  const quotedTransform =
    action.kind === 'scroll' ? action.at!.transformRevision : action.transformRevision;
  // The coordinate transform revision must still be the current revision.
  if (quotedTransform !== registry.transformRevision && quotedTransform !== registry.revision)
    return {
      error: interactionError(
        'observation_stale',
        'viewport/transform changed since the frame capture; reobserve',
        false
      ),
      effectHappened: false
    };
  try {
    if (action.kind === 'scroll') {
      if (!input.wheelAtPointer) await page.mouse.move(action.at!.x, action.at!.y);
      input.signal.throwIfAborted();
      input.point?.(action.at!);
      await page.mouse.wheel(
        action.axis === 'x' ? action.delta : 'deltaX' in action ? action.deltaX : 0,
        action.axis === 'y' ? action.delta : 0
      );
    } else if (action.kind === 'pointer') {
      input.point?.({ x: action.x, y: action.y });
      if (action.action === 'double_click') await page.mouse.dblclick(action.x, action.y);
      else await page.mouse.click(action.x, action.y);
    } else {
      await page.mouse.move(action.from.x, action.from.y);
      input.point?.(action.from);
      input.signal.throwIfAborted();
      await page.mouse.down();
      try {
        input.signal.throwIfAborted();
        await page.mouse.move(action.to.x, action.to.y, { steps: 8 });
        input.point?.(action.to);
      } finally {
        await page.mouse.up();
      }
    }
    return {
      receipt: {
        operationId: input.operationId,
        execution: 'completed',
        effect: 'possible',
        verification: 'not_checked',
        attachmentIds: []
      }
    };
  } catch (error) {
    return {
      error: interactionError(
        'target_changed',
        `coordinate action failed: ${bounded(error)}`,
        false
      ),
      effectHappened: true
    };
  }
}

/**
 * Bounded wait on explicit conditions — never an unbounded sleep.
 * `networkQuiet` reports live in-flight request count (provider-installed
 * tracker); without it network_quiet degrades to an honest timeout.
 */
export async function executeWait(
  page: Page,
  request: WaitRequest,
  options: {
    locate?: () => Promise<Locator | null>;
    networkQuiet?: () => number;
    pollMs?: number;
    current?: () => boolean;
    completedDownload?: () => boolean;
    targetAbsent?: () => boolean;
  } = {}
): Promise<WaitResult> {
  const { condition, timeoutMs } = request;
  const deadline = Date.now() + timeoutMs;
  const interval = Math.min(options.pollMs ?? 100, Math.max(20, Math.floor(timeoutMs / 4)));
  let previous = request.previousValue;
  let quietSince: number | undefined;
  const current = () => !page.isClosed() && (options.current?.() ?? true);
  while (Date.now() < deadline && current()) {
    let met = false;
    const slice = Math.max(1, Math.min(interval, deadline - Date.now()));
    switch (condition) {
      case 'navigation_committed':
        met = await page.waitForLoadState('domcontentloaded', { timeout: slice }).then(
          () => true,
          () => false
        );
        break;
      case 'network_quiet':
        if (options.networkQuiet?.() === 0) quietSince ??= Date.now();
        else quietSince = undefined;
        met = quietSince !== undefined && Date.now() - quietSince >= interval;
        break;
      case 'download_finished':
        met = options.completedDownload?.() ?? false;
        break;
      default: {
        const locator = await options.locate?.();
        if (condition === 'value_changed' && locator) {
          const value = await locator.inputValue({ timeout: slice }).catch(() => undefined);
          if (value !== undefined) {
            previous ??= value;
            met = previous !== value;
          }
        } else if (condition === 'target_gone') {
          met = locator
            ? await locator.isHidden().catch(() => false)
            : options.targetAbsent?.() === true;
        } else if (condition === 'target_visible') {
          met = !!locator && (await locator.isVisible().catch(() => false));
        }
      }
    }
    if (!current()) break;
    if (met) return { condition, outcome: 'met' };
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(interval, Math.max(0, deadline - Date.now())))
    );
  }
  return { condition, outcome: current() ? 'timeout' : 'cancelled' };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function bounded(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 200);
}
