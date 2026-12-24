/**
 * WP09 §10.3 step 4 — 元素标注 on steer inputs. The annotation is the user's
 * target mark from a live observation surface: it PRESERVES the source
 * observation (observationId + revision) and, when the mark came from a frame,
 * the capture's transform version, so a consumer can reject it against a newer
 * observation instead of trusting stale coordinates.
 *
 * Annotations ride the steer input's content object (`{ text, annotations }`)
 * and are validated at the submission boundary; the delivery seam renders the
 * validated block into the delivered supplement text. They never bypass the
 * accepted-input mechanism into agent memory.
 */

/** Bounds shared by the submission validation and the delivery re-check. */
export const STEER_ANNOTATIONS_MAX = 16;
const ANNOTATION_REF_MAX = 200;
const ANNOTATION_NOTE_MAX = 2_000;

export interface SteerTargetAnnotation {
  /** The interaction resource the observation belongs to. */
  resourceId: string;
  /** Target reference inside that observation (registry ref, never a raw selector). */
  targetRef: string;
  /** Source observation the mark was made against. */
  observationId: string;
  /** Revision of that observation at mark time. */
  revision: number;
  /**
   * Transform revision of the frame the mark was made on, when a frame was
   * the source surface — screenshot compression/cropping changes coordinates,
   * so the transform version travels with the mark.
   */
  transformRevision?: number;
  /** Human note on the mark — optional, mirroring the interaction-side record. */
  note?: string;
}

const ANNOTATION_KEYS = new Set([
  'resourceId',
  'targetRef',
  'observationId',
  'revision',
  'transformRevision',
  'note'
]);

function isAnnotation(value: unknown): value is SteerTargetAnnotation {
  if (!value || typeof value !== 'object') return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !ANNOTATION_KEYS.has(key))) return false;
  const mark = value as Record<string, unknown>;
  return (
    typeof mark.resourceId === 'string' &&
    mark.resourceId.length > 0 &&
    mark.resourceId.length <= ANNOTATION_REF_MAX &&
    typeof mark.targetRef === 'string' &&
    mark.targetRef.length > 0 &&
    mark.targetRef.length <= ANNOTATION_REF_MAX &&
    typeof mark.observationId === 'string' &&
    mark.observationId.length > 0 &&
    mark.observationId.length <= ANNOTATION_REF_MAX &&
    Number.isSafeInteger(mark.revision) &&
    (mark.revision as number) >= 0 &&
    (mark.transformRevision === undefined ||
      (Number.isSafeInteger(mark.transformRevision) && (mark.transformRevision as number) >= 0)) &&
    (mark.note === undefined ||
      (typeof mark.note === 'string' && mark.note.length <= ANNOTATION_NOTE_MAX))
  );
}

/**
 * Validate the annotations block of a steer content object. Returns the
 * validated marks, `undefined` when the content carries no annotations, or
 * `null` when the block is present but malformed (the submission boundary
 * refuses on `null`).
 */
export function validateSteerAnnotations(
  content: unknown
): SteerTargetAnnotation[] | undefined | null {
  if (content === null || content === undefined) return undefined;
  if (typeof content !== 'object' || Array.isArray(content)) return undefined;
  const raw = (content as { annotations?: unknown }).annotations;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > STEER_ANNOTATIONS_MAX) return null;
  const marks: SteerTargetAnnotation[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isAnnotation(entry)) return null;
    const key = `${entry.resourceId}\n${entry.observationId}\n${entry.targetRef}`;
    if (seen.has(key)) return null;
    seen.add(key);
    marks.push(entry);
  }
  return marks;
}

/** Extract the human text of a steer content object (legacy shapes included). */
export function steerTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (
    content &&
    typeof content === 'object' &&
    typeof (content as { text?: unknown }).text === 'string'
  )
    return (content as { text: string }).text;
  return '';
}
