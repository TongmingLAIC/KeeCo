/**
 * Human input mapping — client side, pure.
 *
 * Client input events (pointer, wheel, keys, IME composition, touch) map to
 * the SAME SemanticAction union the model uses — one admission path, one
 * receipt vocabulary. Coordinates are only valid against the exact
 * coordinate transform they were read from: rotation, zoom/DPI, or viewport
 * change invalidates them and the mapping refuses precisely instead of
 * sending likely-wrong pixels.
 *
 * Chinese input goes through composition events: keys during an active
 * composition are IME-internal and are never forwarded; the committed text
 * lands as one set_text append — no per-keystroke pinyin garbage reaches the
 * page and no password-like intermediate buffer is retained.
 */

import { z } from 'zod';
import {
  ACTION_KEYS_MAX,
  ACTION_TEXT_MAX,
  type CoordinateTransform,
  type KeyToken,
  type ObservedTarget,
  type SemanticAction
} from '@keeco/interaction-contracts';

/** Raw client input events, pre-mapping (transport-level shapes). */
export const clientInputEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('pointer'),
    action: z.enum(['click', 'double_click']),
    /** Screen pixels inside the client's rendered frame viewport. */
    x: z.number().min(0).max(100_000),
    y: z.number().min(0).max(100_000)
  }),
  z.strictObject({
    type: z.literal('drag'),
    fromX: z.number().min(0).max(100_000),
    fromY: z.number().min(0).max(100_000),
    toX: z.number().min(0).max(100_000),
    toY: z.number().min(0).max(100_000)
  }),
  z.strictObject({
    type: z.literal('wheel'),
    axis: z.enum(['x', 'y']),
    /** Screen-pixel delta; mapped to logical pixels via the transform scale. */
    delta: z.number().min(-100_000).max(100_000)
  }),
  z.strictObject({
    type: z.literal('key'),
    keys: z.array(z.string().min(1).max(32)).min(1).max(ACTION_KEYS_MAX)
  }),
  /** IME: composition start/update are buffering only — never forwarded. */
  z.strictObject({
    type: z.literal('composition_start')
  }),
  z.strictObject({
    type: z.literal('composition_update'),
    /** Kept in the mapper only to track state; not sent anywhere. */
    buffer: z.string().max(ACTION_TEXT_MAX)
  }),
  z.strictObject({
    type: z.literal('composition_commit'),
    text: z.string().min(1).max(ACTION_TEXT_MAX)
  }),
  /** Touch tap maps to a pointer click at the tapped point (A25: one action set). */
  z.strictObject({
    type: z.literal('touch_tap'),
    x: z.number().min(0).max(100_000),
    y: z.number().min(0).max(100_000)
  })
]);
export type ClientInputEvent = z.infer<typeof clientInputEventSchema>;

/** Precise mapping refusals (A28 spirit: exact reason, never "input failed"). */
export type InputMappingRefusal =
  | { code: 'transform_stale'; detail: string }
  | { code: 'coordinate_out_of_bounds'; detail: string }
  | { code: 'ignored_during_composition'; detail: string }
  | { code: 'invalid_key_token'; detail: string };

export type MappingOutcome =
  | { action: SemanticAction }
  | { refused: InputMappingRefusal }
  | { ignored: true; reason: 'composition_buffering' };

/** The transform context a frame's coordinates are valid in. */
export interface TransformContext {
  readonly transform: CoordinateTransform;
  /** frameRef of the capture the client viewport renders. */
  readonly frameRef: string;
  /** Target to attribute actions to (the observed target the frame belongs to). */
  readonly target: ObservedTarget;
}

/**
 * Map screen pixels (the client's rendered frame) to logical pixels via the
 * capture transform: undo scale, apply rotation. Rotation other than '0'
 * cannot be undone from viewport pixels alone without knowing the client's
 * own orientation — the honest answer is a refusal demanding a fresh frame
 * (the client re-renders the new orientation and quotes its transform).
 */
function toLogical(
  x: number,
  y: number,
  context: TransformContext
): { x: number; y: number } | { refused: InputMappingRefusal } {
  const { transform } = context;
  if (!Number.isFinite(transform.scale) || transform.scale <= 0) {
    return {
      refused: {
        code: 'transform_stale',
        detail: `invalid capture transform scale ${transform.scale}; re-render and quote the new transform`
      }
    };
  }
  if (transform.rotation !== '0') {
    return {
      refused: {
        code: 'transform_stale',
        detail: `frame captured at rotation ${transform.rotation}°; re-render and quote the new transform`
      }
    };
  }
  const logicalX = transform.origin.x + x / transform.scale;
  const logicalY = transform.origin.y + y / transform.scale;
  if (
    !Number.isFinite(logicalX) ||
    !Number.isFinite(logicalY) ||
    logicalX < 0 ||
    logicalY < 0 ||
    logicalX > transform.logicalWidth ||
    logicalY > transform.logicalHeight
  ) {
    return {
      refused: {
        code: 'coordinate_out_of_bounds',
        detail: `(${logicalX.toFixed(1)}, ${logicalY.toFixed(1)}) outside logical viewport ${transform.logicalWidth}x${transform.logicalHeight}`
      }
    };
  }
  return { x: Math.round(logicalX), y: Math.round(logicalY) };
}

/**
 * Key-token lint: the schema's grammar is validated by the action schema at
 * the boundary; the mapper checks the shape early so a client bug surfaces
 * as `invalid_key_token`, not as a generic schema blast at the server.
 */
const keyTokenPattern =
  /^[A-Za-z0-9^](?:[A-Za-z0-9^+_-]{0,31})(?:\+[A-Za-z0-9^](?:[A-Za-z0-9^+_-]{0,31})){0,5}$/;

export interface InputMappingState {
  /** True between composition_start and composition_commit. */
  composing: boolean;
}

export const initialMappingState = (): InputMappingState => ({ composing: false });

/**
 * Map one client event to a semantic action. Pure: the caller owns the
 * composition state and threads it (adapters keep it per focused element).
 */
export function mapClientInput(
  event: ClientInputEvent,
  context: TransformContext,
  state: InputMappingState
): MappingOutcome {
  switch (event.type) {
    case 'composition_start': {
      state.composing = true;
      return { ignored: true, reason: 'composition_buffering' };
    }
    case 'composition_update': {
      // Buffering only — the intermediate pinyin never leaves the client.
      return { ignored: true, reason: 'composition_buffering' };
    }
    case 'composition_commit': {
      state.composing = false;
      return {
        action: {
          kind: 'set_text',
          target: context.target,
          text: event.text,
          mode: 'append'
        }
      };
    }
    case 'key': {
      if (state.composing) {
        return {
          refused: {
            code: 'ignored_during_composition',
            detail: 'key events during IME composition are consumed by the input method'
          }
        };
      }
      const invalid = event.keys.find((token) => !keyTokenPattern.test(token));
      if (invalid !== undefined) {
        return {
          refused: { code: 'invalid_key_token', detail: `unrecognised key token: ${invalid}` }
        };
      }
      return { action: { kind: 'key', target: context.target, keys: event.keys as KeyToken[] } };
    }
    case 'pointer': {
      const logical = toLogical(event.x, event.y, context);
      if ('refused' in logical) return logical;
      return {
        action: {
          kind: 'pointer',
          target: context.target,
          frameRef: context.frameRef,
          transformRevision: context.transform.transformRevision,
          x: logical.x,
          y: logical.y,
          action: event.action
        }
      };
    }
    case 'touch_tap': {
      const logical = toLogical(event.x, event.y, context);
      if ('refused' in logical) return logical;
      return {
        action: {
          kind: 'pointer',
          target: context.target,
          frameRef: context.frameRef,
          transformRevision: context.transform.transformRevision,
          x: logical.x,
          y: logical.y,
          action: 'click'
        }
      };
    }
    case 'drag': {
      const from = toLogical(event.fromX, event.fromY, context);
      if ('refused' in from) return from;
      const to = toLogical(event.toX, event.toY, context);
      if ('refused' in to) return to;
      return {
        action: {
          kind: 'drag',
          target: context.target,
          frameRef: context.frameRef,
          transformRevision: context.transform.transformRevision,
          from,
          to
        }
      };
    }
    case 'wheel': {
      const logical = toLogical(0, 0, context);
      if ('refused' in logical) return logical;
      const delta = event.delta / context.transform.scale;
      return {
        action: {
          kind: 'scroll',
          target: context.target,
          axis: event.axis,
          delta: Math.round(delta)
        }
      };
    }
  }
}
