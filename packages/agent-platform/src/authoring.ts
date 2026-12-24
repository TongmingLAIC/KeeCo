import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { ZodError } from 'zod';
import { AgentPlatformError, type EditorDocument } from './types.js';

/** Keep invalid user definitions a domain validation failure at every authoring entry. */
export function parseAuthoringSpec<T>(value: unknown, parse: (input: unknown) => T): T {
  try {
    return parse(value);
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    throw new AgentPlatformError(
      'agent_spec_not_valid',
      'draft specification does not match a supported schema'
    );
  }
}

/**
 * Pure authoring entity semantics, ported from the legacy Go
 * `agent/authoring.go`: trimming, idempotency pair validation, version CAS
 * preconditions, the editor zoom floor, and view digesting. Persistence is
 * the store port's job; these functions never touch I/O.
 */

export const newAgentId = () => newEntityId();
export const newDraftId = () => newEntityId();
export const newEditorDocumentId = () => newEntityId();
export const newRevisionId = () => newEntityId();

// eslint-disable-next-line no-control-regex -- intentional: legacy key hygiene rejects control chars
const CONTROL_CHARS = /[\0-\x1f\x7f]/;

export function requireValues(...values: readonly string[]): void {
  for (const value of values) {
    if (value.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'required value is empty');
  }
}

/**
 * Legacy WithCreateIdempotency: the pair is all-or-nothing, the key is
 * bounded and control-char free, the fingerprint is a sha256 content digest.
 */
export function validateCreateIdempotency(key: string | null, fingerprint: string | null): void {
  if (key === null && fingerprint === null) return;
  if (key === null || fingerprint === null)
    throw new AgentPlatformError(
      'agent_invalid',
      'create idempotency requires both key and fingerprint'
    );
  const trimmedKey = key.trim();
  if (
    trimmedKey === '' ||
    trimmedKey.length > 160 ||
    CONTROL_CHARS.test(trimmedKey) ||
    !/^sha256:[0-9a-f]{64}$/.test(fingerprint)
  )
    throw new AgentPlatformError('agent_invalid', 'invalid create idempotency pair');
}

export function assertVersion(expected: number, actual: number): void {
  if (expected !== actual)
    throw new AgentPlatformError(
      'agent_version_conflict',
      `expected version ${expected}, current is ${actual}`
    );
}

export const EDITOR_MIN_ZOOM = 0.01;

export function emptyEditorDocument(): EditorDocument {
  return {
    nodeViews: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    collapsedGroupIds: [],
    nodeGroups: [],
    selectedElementIds: [],
    panel: { activePanel: '', leftCollapsed: false, rightCollapsed: false }
  };
}

export function assertEditorDocument(document: EditorDocument): void {
  if (document.viewport.zoom < EDITOR_MIN_ZOOM)
    throw new AgentPlatformError('agent_invalid', 'editor viewport zoom below 0.01');
}

/** Deep clone + sha256 of the stable view serialization (legacy editorDigest). */
export function editorViewDigest(document: EditorDocument): string {
  const clone = structuredClone(document);
  const json = JSON.stringify(clone, Object.keys(flattenKeys(clone)).sort());
  return `sha256:${createHash('sha256').update(json, 'utf8').digest('hex')}`;
}

// T1: server-side avatar identity shapes. Bundled library avatars are static
// asset paths; uploads are pinned to their attachment-plane id (UUID v7).
const ATTACHMENT_AVATAR_REF = /^attachment:[0-9a-f][0-9a-f-]{35}$/;

/**
 * Normalizes an avatar persistence reference. `undefined` means "callers
 * left the field alone"; null/'' clears it back to the platform default.
 * Everything else must be a rooted static path or `attachment:<uuid>` — data
 * URLs are refused because uploaded bytes belong to the attachment plane.
 */
export function normalizeAvatarRef(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > 512 || CONTROL_CHARS.test(trimmed))
    throw new AgentPlatformError('agent_invalid', 'avatar reference is malformed');
  if (!trimmed.startsWith('/') && !ATTACHMENT_AVATAR_REF.test(trimmed))
    throw new AgentPlatformError(
      'agent_invalid',
      'avatar reference must be a static asset path or attachment id'
    );
  return trimmed;
}

function flattenKeys(value: unknown, into: Record<string, true> = {}): Record<string, true> {
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      into[key] = true;
      flattenKeys(nested, into);
    }
  }
  return into;
}
