/**
 * View negotiation — client side, pure.
 *
 * A view session is PRESENTATION: which transport carries live frames to this
 * client and which presentation-only features it may use. Negotiation can
 * never widen authority: the same grants produce the same effective
 * capabilities for web, desktop, mobile and cli — only the transport choice
 * and presentation features differ, because those describe what the client
 * can render, not what it is allowed to do. Watching is also NOT input: a
 * view ticket admits frames to an audience; the control channel checks the
 * controller lease separately — that split lives in the server gateway,
 * the types here are what a client holds.
 */

import { z } from 'zod';
import {
  clientKindSchema,
  clientPresentationSchema,
  resolveOptionalCapabilities,
  viewTransportSchema,
  type ClientKind,
  type ClientPresentation,
  type ViewTransport
} from '@keeco/interaction-contracts';

/** What the server reports about the resource's view capability. */
export interface ViewFacts {
  /** Transports the provider + node actually support right now. */
  readonly viewTransports: readonly ViewTransport[];
  /** Provider availability; an unavailable provider has no live view. */
  readonly available: boolean;
  readonly availabilityReason?: string;
  /** Presentation-feature tokens already granted to this account. */
  readonly grantedPresentation: ReadonlySet<string>;
  /** Current control fence — tickets die with a fence bump. */
  readonly fence: number;
}

/** A client-held view ticket: opaque reference + the facts it was bound to. */
export const viewTicketSchema = z.strictObject({
  ticketRef: z.string().min(1).max(128),
  transport: viewTransportSchema,
  /** Audience the frames may reach: this account (never "anyone"). */
  audience: z.enum(['account', 'session_share']),
  resourceId: z.string().min(1).max(128),
  fence: z.number().int().min(0),
  expiresAt: z.string().min(1).max(64)
});
export type ViewTicket = z.infer<typeof viewTicketSchema>;

export type ViewNegotiationOutcome =
  | {
      negotiated: true;
      transport: ViewTransport;
      presentationFeatures: string[];
      /** Server-bound ticket the client presents on the frame channel. */
      ticket: ViewTicket;
    }
  | {
      negotiated: false;
      /** Precise, bounded reason — A28's exact-missing-capability rule. */
      reason:
        | 'provider_unavailable'
        | 'no_common_transport'
        | 'client_cannot_render'
        | 'view_not_granted';
      detail: string;
    };

export interface ViewNegotiationInput {
  readonly clientKind: ClientKind;
  readonly presentation: ClientPresentation;
  readonly facts: ViewFacts;
  /** Presentation tokens this client would like (all still grant-gated). */
  readonly wants?: readonly string[];
  /** Builds the server-side ticket once a transport is chosen. */
  readonly issueTicket: (transport: ViewTransport) => ViewTicket;
}

/**
 * Transport preference is the one place client kind legitimately appears:
 * it orders the candidates (a web client speaks WSS screencast; a mobile
 * native view prefers its own frame component). The candidate SET is still
 * provider∩grant derived — a preference can only pick among admitted
 * transports, never add one.
 */
function transportPreference(clientKind: ClientKind): ViewTransport[] {
  switch (clientKind) {
    case 'web':
      return ['cdp-screencast', 'native-frame', 'remote-desktop'];
    case 'desktop':
      return ['native-frame', 'cdp-screencast', 'remote-desktop'];
    case 'mobile':
      return ['native-frame', 'remote-desktop', 'cdp-screencast'];
    case 'cli':
      return ['none'];
  }
}

export function negotiateView(input: ViewNegotiationInput): ViewNegotiationOutcome {
  const { facts, presentation } = input;
  if (!facts.available) {
    return {
      negotiated: false,
      reason: 'provider_unavailable',
      detail: facts.availabilityReason ?? 'provider unavailable for this resource'
    };
  }
  const admitted = new Set(facts.viewTransports);
  // 'none' is always admissible: it means "no live frames, text states only".
  if (!admitted.has('none')) admitted.add('none');
  const candidates = transportPreference(input.clientKind).filter((transport) =>
    admitted.has(transport)
  );
  if (candidates.length === 0) {
    return {
      negotiated: false,
      reason: 'no_common_transport',
      detail: 'provider transports and client preference share no transport'
    };
  }
  // A client that cannot render images (or one whose only common transport is
  // 'none') still negotiates — it gets the text-only transport precisely, not
  // a refusal: text states and step cards remain fully usable.
  const renderable = candidates.filter((transport) => transport !== 'none');
  const transport: ViewTransport =
    presentation.rendersImages && renderable.length > 0 ? renderable[0]! : 'none';
  const presentationFeatures = resolveOptionalCapabilities(
    input.wants ?? [],
    facts.grantedPresentation
  );
  return {
    negotiated: true,
    transport,
    presentationFeatures,
    ticket: input.issueTicket(transport)
  };
}

/** Client-side ticket freshness check (the gateway re-checks authoritatively). */
export function ticketUsable(
  ticket: ViewTicket,
  now: string,
  context: { resourceId: string; fence: number }
): boolean {
  if (ticket.resourceId !== context.resourceId) return false;
  if (ticket.fence !== context.fence) return false;
  const expiresAtMs = Date.parse(ticket.expiresAt);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs)) return false;
  return expiresAtMs > nowMs;
}

export { clientKindSchema, clientPresentationSchema };
