/**
 * Client-side state projection.
 *
 * Form-independent: these are pure functions over facts the server reports.
 * A React adapter, a desktop adapter and a mobile adapter all consume the
 * same projection — client kind changes PRESENTATION only, never authority
 * (A25). Nothing here may decide behavior from `isMobile`-style flags: the
 * only client-kind input is which presentation facts to emphasise, and even
 * those come from the negotiated session, not from sniffing.
 *
 * Reconnect/resync discipline: after a suspension or cursor gap the
 * projection is recomputed from server truth, queued client inputs are
 * DISCARDED (never auto-replayed), and coordinates quoted against an older
 * transform are invalidated. Suspension affects the controller projection
 * only — the task/resource identity is never rebuilt client-side.
 */

import { z } from 'zod';
import { revisionSchema } from '@keeco/interaction-contracts';

/** Control mode mirrors the server's lease truth. */
export const controlModeSchema = z.enum(['agent', 'human', 'paused', 'closed']);
export type ControlMode = z.infer<typeof controlModeSchema>;

/**
 * What the UI should show as "waiting on" — distinct states, not one spinner
 * (§12.3: 等待登录/设备上线/授权 are different states).
 */
export const waitingOnSchema = z.enum([
  'nothing',
  'login',
  'permission',
  'node_online',
  'agent_step',
  'human_input'
]);
export type WaitingOn = z.infer<typeof waitingOnSchema>;

/** Projected resource state as a client should render it. */
export interface ClientResourceState {
  readonly resourceId: string;
  readonly controlMode: ControlMode;
  readonly controller: { readonly subjectId: string; readonly since: string } | null;
  readonly currentTarget: { readonly targetRef: string; readonly label: string } | null;
  readonly waitingOn: WaitingOn;
  readonly lastFrameAt: string | null;
  /** Surface revision the projection was computed at. */
  readonly revision: number;
  /** Bumped whenever the client must discard local assumptions and resync. */
  readonly resyncRequired: boolean;
}

/** Server facts one projection is computed from (the API layer fills this). */
export interface BrowserPageFacts {
  readonly url?: string | undefined;
  readonly replacesResourceId?: string | undefined;
  readonly recovery?: 'available' | 'opening' | 'failed' | undefined;
}
export interface StateFacts {
  readonly desktop?: true | undefined;
  readonly desktopMode?:
    'background' | 'ready' | 'realtime' | 'blocked' | 'interrupted' | undefined;
  readonly agentHasControl?: boolean | undefined;
  readonly status?: string | undefined;
  readonly hostRestarted?: boolean | undefined;
  readonly browserPage?: BrowserPageFacts | undefined;
  readonly resourceId: string;
  readonly controlMode: ControlMode;
  readonly controller: { subjectId: string; since: string } | null;
  readonly currentTarget: { targetRef: string; label: string } | null;
  readonly waitingOn: WaitingOn;
  readonly lastFrameAt: string | null;
  readonly revision: number;
  /** Fence of the controller lease at capture time; moves on every transfer. */
  readonly fence: number;
  /** Latest event cursor the facts were captured after. */
  readonly eventCursor: string;
}

/** Projection input: fresh server facts plus what the client believed. */
export interface ProjectionInput {
  readonly facts: StateFacts;
  readonly believed: ClientResourceState | null;
  /** Fence the client's controller tokens were issued under, if any. */
  readonly believedFence: number | null;
  /** Cursor the client last consumed; a gap forces resync. */
  readonly lastConsumedCursor: string | null;
}

/**
 * Project fresh server facts into client state. The projection itself is
 * always the server truth — resync flags the DISCARD of local assumptions
 * (queued inputs, cached coordinates), never a client-side rewrite of facts.
 */
export function projectClientState(input: ProjectionInput): ClientResourceState {
  const { facts, believed, believedFence, lastConsumedCursor } = input;
  let resyncRequired = false;
  if (believed) {
    // Any transfer of control, any surface revision move, or a fence bump
    // (control transfer killed the client's tokens) invalidates them.
    if (facts.controlMode !== believed.controlMode) resyncRequired = true;
    if (facts.revision !== believed.revision) resyncRequired = true;
  }
  if (believedFence !== null && facts.fence !== believedFence) resyncRequired = true;
  if (lastConsumedCursor !== null && facts.eventCursor !== lastConsumedCursor) {
    // A cursor gap means events were missed — the client cannot assume its
    // picture of targets/frames is current.
    resyncRequired = true;
  }
  return {
    resourceId: facts.resourceId,
    controlMode: facts.controlMode,
    controller: facts.controller,
    currentTarget: facts.currentTarget,
    waitingOn: facts.waitingOn,
    lastFrameAt: facts.lastFrameAt,
    revision: facts.revision,
    resyncRequired
  };
}

/**
 * Suspension (mobile backgrounding, lock screen, network switch) affects the
 * CONTROLLER projection only: the controller stops being authoritative
 * input source, but the underlying task/resource is untouched — no client
 * action may rebuild or restart it. Returns what the UI should show while
 * suspended and what happens on resume.
 */
export interface SuspensionPlan {
  /** Controller input is not accepted while suspended (client-side hint). */
  readonly inputHeld: true;
  /** The task itself keeps running server-side — never rebuilt. */
  readonly taskRebuilt: false;
  /** On resume: pull fresh state + events before accepting input again. */
  readonly onResume: 'full_resync';
}

export function suspendController(): SuspensionPlan {
  return { inputHeld: true, taskRebuilt: false, onResume: 'full_resync' };
}

/**
 * A27: what to do with queued (unsent or unacked) client inputs after a
 * resync. They are DISCARDED — auto-replaying stale input against a moved
 * surface is exactly the hazard the design forbids. Returns what was
 * dropped so the adapter can surface it honestly.
 */
export function discardQueuedInputs(
  queued: ReadonlyArray<{ submittedAt: string; kind: string; targetRef?: string }>
): { discarded: number } {
  return { discarded: queued.length };
}

/** Cursor-resume check for the event tail: where to continue after reconnect. */
export function resumeCursor(
  lastConsumed: string | null,
  serverTail: string
): { cursor: string; missed: boolean } {
  if (lastConsumed === null) return { cursor: serverTail, missed: true };
  return { cursor: lastConsumed, missed: lastConsumed !== serverTail };
}

/** Revision freshness guard shared by input mapping and the view adapter. */
export function revisionCurrent(quoted: number, current: number): boolean {
  return quoted === current;
}

export { revisionSchema };
