import { z } from 'zod';
import { entityIdSchema, externalTokenSchema, revisionSchema } from './identity.js';

/**
 * Observation contracts — plugin-system design §8.4/§11.3.
 *
 * An observation is a bounded, revisioned view of one surface region at one
 * capture time. DOM/AX parts return only the requested scope with explicit
 * truncation markers (a silent omission would let a model conclude an element
 * does not exist); image parts reference an owned attachment and carry the
 * exact coordinate transform their pixels are valid in.
 */

/** Logical-pixel magnitude bound for captured frames (§17 image budget). */
export const OBSERVATION_IMAGE_MAX_BYTES = 786_432;
/** Encoded image long-edge bound. */
export const OBSERVATION_IMAGE_MAX_EDGE_PX = 1_600;
/** Per-part node budget for DOM/AX summaries. */
export const OBSERVATION_NODES_MAX = 4_000;

const pixels = z.number().int().min(1).max(16_384);

/**
 * Coordinate transform — the mapping from captured pixels to node logical
 * coordinates. `transformRevision` bumps on resize/rotation/DPI/topology
 * change; actions referencing an older revision are rejected as stale.
 */
export const coordinateTransformSchema = z.strictObject({
  transformRevision: revisionSchema,
  origin: z.strictObject({ x: z.number().min(0).max(100_000), y: z.number().min(0).max(100_000) }),
  /** Captured pixels per logical pixel at capture time. */
  scale: z.number().min(0.05).max(64),
  rotation: z.enum(['0', '90', '180', '270']),
  capturedWidthPx: pixels,
  capturedHeightPx: pixels,
  logicalWidth: z.number().min(1).max(32_768),
  logicalHeight: z.number().min(1).max(32_768)
});
export type CoordinateTransform = z.infer<typeof coordinateTransformSchema>;

/**
 * A backend-mapped target reference: `targetRef` is resolved by the owner
 * against the exact observation/generation it came from, and `revision` is
 * the surface revision it was captured at. Models cannot fabricate provider
 * tokens — they can only quote refs a prior observation handed out.
 */
export const observedTargetSchema = z.strictObject({
  observationId: entityIdSchema,
  targetRef: externalTokenSchema,
  revision: revisionSchema
});
export type ObservedTarget = z.infer<typeof observedTargetSchema>;

export const boundingBoxSchema = z.strictObject({
  x: z.number().min(0).max(100_000),
  y: z.number().min(0).max(100_000),
  width: z.number().min(0).max(32_768),
  height: z.number().min(0).max(32_768)
});
export type BoundingBox = z.infer<typeof boundingBoxSchema>;

/** DOM-scope summary: flat, bounded, explicitly truncated. */
export const domObservationPartSchema = z.strictObject({
  mode: z.literal('dom'),
  frameRef: externalTokenSchema,
  url: z.string().max(2_048).optional(),
  nodes: z
    .array(
      z.strictObject({
        ref: externalTokenSchema,
        role: z.string().min(1).max(64),
        href: z.string().max(2_048).optional(),
        name: z.string().max(1_000).optional(),
        valuePreview: z.string().max(200).optional(),
        valueTruncated: z.boolean().optional(),
        nameTruncated: z.boolean().optional(),
        sensitive: z.boolean().optional(),
        actionable: z.boolean(),
        parentRef: externalTokenSchema.optional(),
        box: boundingBoxSchema.optional()
      })
    )
    .max(OBSERVATION_NODES_MAX),
  truncated: z.boolean(),
  /** When truncated: where observation can continue — never silently dropped. */
  continuation: z
    .strictObject({
      fromRef: externalTokenSchema.optional(),
      remainingHint: z.string().max(200).optional()
    })
    .optional()
});
export type DomObservationPart = z.infer<typeof domObservationPartSchema>;

/** Accessibility-tree scope: window/app elements with AX roles and actions. */
export const axObservationPartSchema = z.strictObject({
  mode: z.literal('ax'),
  windowRef: externalTokenSchema.optional(),
  appRef: externalTokenSchema.optional(),
  nodes: z
    .array(
      z.strictObject({
        ref: externalTokenSchema,
        axRole: z.string().min(1).max(64),
        label: z.string().max(1_000).optional(),
        valuePreview: z.string().max(200).optional(),
        supportedActions: z.array(z.string().min(1).max(64)).max(32).optional(),
        parentRef: externalTokenSchema.optional(),
        box: boundingBoxSchema.optional()
      })
    )
    .max(OBSERVATION_NODES_MAX),
  truncated: z.boolean(),
  continuation: z
    .strictObject({
      fromRef: externalTokenSchema.optional(),
      remainingHint: z.string().max(200).optional()
    })
    .optional()
});
export type AxObservationPart = z.infer<typeof axObservationPartSchema>;

/** Visual scope: an owned attachment plus its exact coordinate transform. */
export const imageObservationPartSchema = z.strictObject({
  mode: z.literal('image'),
  attachmentRef: entityIdSchema,
  frameRef: externalTokenSchema,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  byteSize: z.number().int().min(1).max(OBSERVATION_IMAGE_MAX_BYTES),
  widthPx: pixels,
  heightPx: pixels,
  transform: coordinateTransformSchema
});
export type ImageObservationPart = z.infer<typeof imageObservationPartSchema>;

export const observationPartSchema = z.discriminatedUnion('mode', [
  domObservationPartSchema,
  axObservationPartSchema,
  imageObservationPartSchema
]);
export type ObservationPart = z.infer<typeof observationPartSchema>;

export const observationSchema = z.strictObject({
  observationId: entityIdSchema,
  resourceId: entityIdSchema,
  activationId: entityIdSchema,
  generation: revisionSchema,
  capturedAt: z.iso.datetime(),
  /** Surface revision at capture; actions quoting older revisions are stale. */
  revision: revisionSchema,
  /** The surface region this observation covers (tab, window, frame). */
  targetRef: externalTokenSchema,
  parts: z.array(observationPartSchema).min(1).max(8),
  /** Budget markers for accounting; absence means within default budgets. */
  truncated: z.boolean()
});
export type Observation = z.infer<typeof observationSchema>;

/**
 * Pure freshness predicates. Revision comparison only — never wall clock.
 * `expected` in an envelope must satisfy these against the current state or
 * the node rejects with `observation_stale`/`target_changed`.
 */
export function isObservationCurrent(observation: Observation, currentRevision: number): boolean {
  return observation.revision === currentRevision;
}

export function isTransformCurrent(
  transform: CoordinateTransform,
  actionTransformRevision: number
): boolean {
  return transform.transformRevision === actionTransformRevision;
}
