/**
 * Typed ClientPort caller — the shape every form adapter
 * (React web, desktop, mobile native via schema) drives. This module holds
 * NO transport of its own: the adapter injects a `ClientTransport` (fetch,
 * WSS, native bridge). It validates every response with the shared contract
 * schemas — a malformed or drifted server answer surfaces as a contract
 * error, never as silently mis-typed state.
 *
 * Authority asymmetry: the client may pre-check (fence/revision freshness)
 * for fast feedback, but every admission decision is the server's — a client
 * refusal is UX, a server refusal is truth. Late input from a superseded
 * controller is rejected by the NODE, not by disabling a button.
 */

import { z } from 'zod';
import {
  actionReceiptSchema,
  negotiatedSessionSchema,
  clientHelloSchema,
  clientKindSchema,
  clientPresentationSchema,
  actionRequestSchema,
  type ActionReceipt,
  type ClientKind,
  type ClientPresentation,
  type NegotiatedSession
} from '@keeco/interaction-contracts';
import type { ClientResourceState, StateFacts } from './state.js';
import { projectClientState } from './state.js';

/** Adapter-provided transport: one request channel + one event channel. */
export interface ClientTransport {
  request(path: string, body: unknown): Promise<unknown>;
  /** Subscribe to the resource event tail; returns an unsubscribe. */
  subscribeEvents(
    resourceId: string,
    cursor: string | null,
    onEvent: (event: ClientTailEvent) => void
  ): () => void;
}

export const clientTailEventSchema = z.object({
  eventId: z.string().min(1).max(128),
  type: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  payload: z.record(z.string(), z.unknown()).default({})
});
export type ClientTailEvent = z.infer<typeof clientTailEventSchema>;

export const stateResponseSchema = z.strictObject({
  desktop: z.literal(true).optional(),
  desktopMode: z.enum(['background', 'ready', 'realtime', 'blocked', 'interrupted']).optional(),
  agentHasControl: z.boolean().optional(),
  status: z.string().optional(),
  hostRestarted: z.boolean().optional(),
  browserPage: z
    .strictObject({
      url: z.string().optional(),
      replacesResourceId: z.string().optional(),
      recovery: z.enum(['available', 'opening', 'failed']).optional()
    })
    .optional(),
  resourceId: z.string().min(1).max(128),
  controlMode: z.enum(['agent', 'human', 'paused', 'closed']),
  controller: z
    .strictObject({
      subjectId: z.string().min(1).max(128),
      since: z.string().min(1).max(64)
    })
    .nullable(),
  currentTarget: z
    .strictObject({ targetRef: z.string().min(1).max(128), label: z.string().max(500) })
    .nullable(),
  waitingOn: z.enum(['nothing', 'login', 'permission', 'node_online', 'agent_step', 'human_input']),
  lastFrameAt: z.string().min(1).max(64).nullable(),
  revision: z.number().int().min(0),
  fence: z.number().int().min(0),
  eventCursor: z.string().min(1).max(128)
});

export type ClientCallError = { code: 'contract_error' | 'transport_error'; detail: string };

/**
 * The typed client. One instance per (client, resource); adapters keep the
 * composition/input state and call through here.
 */
export class InteractionClient {
  private negotiated: NegotiatedSession | null = null;
  private believed: ClientResourceState | null = null;
  private believedFence: number | null = null;
  private lastConsumedCursor: string | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly transport: ClientTransport,
    private readonly hello: {
      clientKind: ClientKind;
      presentation: ClientPresentation;
      wants?: string[];
    }
  ) {}

  /** §3.4 hello/negotiate — version gate first, unknown major refuses. */
  async negotiate(): Promise<NegotiatedSession | ClientCallError> {
    const hello = clientHelloSchema.parse({
      protocolVersion: { major: 1, minor: 0 },
      kind: 'request',
      role: 'client',
      clientKind: this.hello.clientKind,
      presentation: this.hello.presentation,
      ...(this.hello.wants ? { wants: this.hello.wants } : {}),
      issuedAt: new Date().toISOString()
    });
    const raw = await this.transport.request('interaction.hello', hello);
    const parsed = negotiatedSessionSchema.safeParse(raw);
    if (!parsed.success)
      return { code: 'contract_error', detail: 'server answer failed negotiation schema' };
    this.negotiated = parsed.data;
    return parsed.data;
  }

  /** Projected state, with client-side resync detection on top of server truth. */
  async state(resourceId: string): Promise<ClientResourceState | ClientCallError> {
    const raw = await this.transport.request('interaction.state', { resourceId });
    const parsed = stateResponseSchema.safeParse(raw);
    if (!parsed.success) return { code: 'contract_error', detail: 'state answer failed schema' };
    if (parsed.data.resourceId !== resourceId)
      return { code: 'contract_error', detail: 'state answer resourceId mismatch' };
    const facts: StateFacts = parsed.data;
    const projected = projectClientState({
      facts,
      believed: this.believed,
      believedFence: this.believedFence,
      lastConsumedCursor: this.lastConsumedCursor
    });
    this.believed = projected;
    this.believedFence = facts.fence;
    this.lastConsumedCursor = facts.eventCursor;
    return projected;
  }

  /** Event tail subscription with cursor continuity (A27 resync on gap). */
  subscribe(resourceId: string, onEvent: (event: ClientTailEvent) => void): () => void {
    this.unsubscribe?.();
    let active = true;
    let release: (() => void) | undefined;
    const stop = () => {
      if (!active) return;
      active = false;
      if (this.unsubscribe === stop) this.unsubscribe = null;
      release?.();
    };
    this.unsubscribe = stop;
    try {
      release = this.transport.subscribeEvents(resourceId, this.lastConsumedCursor, (event) => {
        if (!active) return;
        this.lastConsumedCursor = event.eventId;
        onEvent(event);
      });
      if (!active) release();
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }

  /**
   * Submit one mapped human action. The client sends business parameters
   * only (actionRequestSchema); fences/tokens are server-side context. The
   * receipt (or refusal) is the server's authoritative answer.
   */
  async submitAction(input: {
    resourceId: string;
    action: unknown;
    intent?: string;
  }): Promise<
    { receipt: ActionReceipt } | { refused: { code: string; message: string } } | ClientCallError
  > {
    const request = actionRequestSchema.safeParse({
      action: input.action,
      ...(input.intent !== undefined ? { intent: input.intent } : {})
    });
    if (!request.success)
      return { refused: { code: 'invalid_action', message: 'action failed client-side schema' } };
    const raw = await this.transport.request('interaction.action', {
      resourceId: input.resourceId,
      ...request.data
    });
    const parsed = z
      .union([
        z.strictObject({ receipt: actionReceiptSchema }),
        z.strictObject({
          refused: z.strictObject({
            code: z.string().min(1).max(64),
            message: z.string().min(1).max(500)
          })
        })
      ])
      .safeParse(raw);
    if (!parsed.success)
      return { code: 'contract_error', detail: 'action answer matched no known shape' };
    return parsed.data;
  }

  /** Takeover request — answer honestly reflects node confirmation state. */
  async takeover(
    resourceId: string
  ): Promise<
    { controlMode: 'human'; nodeConfirmed: boolean; inFlightUnknown: string[] } | ClientCallError
  > {
    const raw = await this.transport.request('interaction.takeover', { resourceId });
    const parsed = z
      .strictObject({
        controlMode: z.literal('human'),
        nodeConfirmed: z.boolean(),
        inFlightUnknown: z.array(z.string().min(1).max(128)).max(64)
      })
      .safeParse(raw);
    if (!parsed.success) return { code: 'contract_error', detail: 'takeover answer failed schema' };
    return parsed.data;
  }

  /** Hand control back; the server requires a fresh observation to resume. */
  async resume(resourceId: string): Promise<
    | {
        controlMode: 'agent';
        fence: number;
        observationId: string;
        regrantedLeaseId: string | null;
      }
    | ClientCallError
  > {
    const raw = await this.transport.request('interaction.resume', { resourceId });
    const parsed = z
      .strictObject({
        controlMode: z.literal('agent'),
        fence: z.number().int().min(0),
        observationId: z.string().min(1).max(128),
        // Null leaves the tab available for the next authorized run.
        regrantedLeaseId: z.string().min(1).max(128).nullable()
      })
      .safeParse(raw);
    if (!parsed.success) return { code: 'contract_error', detail: 'resume answer failed schema' };
    return parsed.data;
  }

  /** Stop everywhere; `stopConfirmed` false means "stopping…", honestly. */
  async stop(
    resourceId: string,
    reason: string
  ): Promise<{ stopped: boolean; stopConfirmed: boolean; leftovers: string[] } | ClientCallError> {
    const raw = await this.transport.request('interaction.stop', { resourceId, reason });
    const parsed = z
      .strictObject({
        stopped: z.boolean(),
        stopConfirmed: z.boolean(),
        leftovers: z.array(z.string().min(1).max(128)).max(64)
      })
      .safeParse(raw);
    if (!parsed.success) return { code: 'contract_error', detail: 'stop answer failed schema' };
    return parsed.data;
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

export { clientKindSchema, clientPresentationSchema };
