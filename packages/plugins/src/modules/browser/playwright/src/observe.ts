/**
 * Observation building (WP05, design §8.1 browser.observe/§10.2).
 *
 * DOM parts come from a FIXED provider-internal collector — the model never
 * supplies script. Elements are summarised role/name-first with bounded
 * previews and explicit truncation markers; every actionable node gets an
 * opaque targetRef bound to a semantic descriptor at this revision. Image
 * parts go through WP04 media admission (owner-scoped attachment + exact
 * coordinate transform), never inline bytes.
 */

import { newEntityId } from '@keeco/ids';
import {
  OBSERVATION_IMAGE_MAX_BYTES,
  OBSERVATION_NODES_MAX,
  type DomObservationPart,
  type ImageObservationPart,
  type Observation,
  type ObservationPart
} from '@keeco/interaction-contracts';
import type { ObserveRequest, TrustedExecutionEnvelope } from '@keeco/interaction-runtime';
import {
  admitMedia,
  defaultMediaLimits,
  type OwnedAttachmentPort
} from '@keeco/interaction-runtime';
import type { TargetRegistry } from './targets.js';
import type { Page } from 'playwright';

/** Default DOM text budget per observation (§8.1 bounded). */
export const DEFAULT_TEXT_BUDGET_BYTES = 16_384;
const NAME_MAX = 200;
const VALUE_PREVIEW_MAX = 120;
const FALLBACK_DEPTH = 6;

/** Raw collector output (provider-internal, fixed code, never model script). */
interface CollectedNode {
  role: string;
  href?: string;
  name: string | null;
  valuePreview: string | null;
  sensitive: boolean;
  actionable: boolean;
  tag: string;
  id: string | null;
  testId: string | null;
  box: { x: number; y: number; width: number; height: number } | null;
  /** Structural fallback path (provider-computed, bounded depth). */
  structuralPath: string | null;
}

const collectorSource = (includeLinks: boolean) => `(() => {
  const roleFor = (el) => {
    if (el.tagName.toLowerCase() === 'input' && el.type === 'hidden') return null;
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'option') return 'option';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      return 'textbox';
    }
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') return 'heading';
    if (tag === 'img') return 'img';
    if (tag === 'label') return 'label';
    if (tag === 'td') return 'cell';
    if (tag === 'th') return 'columnheader';
    if (tag === 'p') return 'paragraph';
    if (tag === 'dt') return 'term';
    if (tag === 'dd') return 'definition';
    return null;
  };
  const nameFor = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    if (el.id) {
      const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label && label.textContent) return label.textContent.trim();
    }
    const title = el.getAttribute('title');
    if (title) return title;
    if (el.tagName.toLowerCase() === 'input' && ['button', 'submit', 'reset'].includes(el.type)) {
      const value = el.getAttribute('value');
      if (value) return value;
    }
    if (el.matches('textarea, input[type="text"], input:not([type]), input[type="search"], input[type="email"], input[type="tel"], input[type="url"], input[type="password"]')
        && !el.labels?.length && !el.hasAttribute('aria-labelledby')) {
      const placeholder = el.getAttribute('placeholder')?.trim();
      if (placeholder) return placeholder;
    }
    const text = el.textContent ? el.textContent.trim() : '';
    return text || null;
  };
  const structuralPath = (el) => {
    const parts = [];
    let node = el;
    for (let depth = 0; depth < ${FALLBACK_DEPTH} && node && node.nodeType === 1; depth += 1) {
      const tag = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(tag + '#' + CSS.escape(node.id)); break; }
      const parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      const sameTag = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
      const index = sameTag.indexOf(node);
      parts.unshift(tag + ':nth-of-type(' + (index + 1) + ')');
      node = parent;
    }
    return parts.join('>');
  };
  const nodes = [];
  const seen = new Set();
  const walk = (el) => {
    if (nodes.length >= ${OBSERVATION_NODES_MAX}) return;
    if (seen.has(el)) return;
    seen.add(el);
    const role = roleFor(el);
    const style = window.getComputedStyle(el);
    if (role && style.display !== 'none' && style.visibility !== 'hidden') {
      const actionable = el.tagName.toLowerCase() === 'button'
        || (el.tagName.toLowerCase() === 'a' && el.hasAttribute('href'))
        || ['select', 'option', 'textarea', 'input'].includes(el.tagName.toLowerCase());
      const rect = el.getBoundingClientRect();
      const sensitive = el.type === 'password' || /(?:^|\\s)(?:current-password|new-password|one-time-code)(?:\\s|$)/i.test(el.getAttribute('autocomplete') || '');
      nodes.push({
        role, name: nameFor(el),
        href: ${includeLinks} && role === 'link' && typeof el.href === 'string' && el.href.length <= 2048 ? el.href : undefined,
        sensitive,
        valuePreview: !sensitive && 'value' in el ? String(el.value)
          : !sensitive && ['status', 'cell', 'columnheader', 'heading', 'paragraph', 'term', 'definition'].includes(role) && !el.querySelector('input,textarea,select') ? (el.textContent || '').trim() : null,
        actionable, tag: el.tagName.toLowerCase(),
        id: el.id || null,
        testId: el.getAttribute('data-testid'),
        box: rect.width > 0 && rect.height > 0
          ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
          : null,
        structuralPath: structuralPath(el)
      });
    }
    for (const child of el.children) walk(child);
  };
  walk(document.body || document.documentElement);
  return nodes;
})()`;

export interface ObserveDeps {
  readonly attachments: OwnedAttachmentPort;
  readonly newId?: () => string;
}

export interface ObserveInput {
  readonly page: Page;
  readonly includeLinks?: boolean;
  readonly registry: TargetRegistry;
  readonly request: ObserveRequest;
  readonly envelope: TrustedExecutionEnvelope;
  readonly deps: ObserveDeps;
}

/**
 * Build one observation of the page's current surfaces: DOM summary for
 * every frame, optional image of the main frame's viewport. All element refs
 * are minted at the CURRENT revision — quoting an older revision at action
 * time is a stale refusal.
 */
export async function buildObservation(input: ObserveInput): Promise<Observation> {
  const newId = input.deps.newId ?? newEntityId;
  input.registry.snapshotFrames();
  // Quote the snapshot revision, not the live one: every element minted in
  // this observation binds to it, so refs and observation always agree.
  const revision = input.registry.snapshotRevision;
  const parts: ObservationPart[] = [];
  const surfaces = input.registry.listSurfaces().filter((surface) => surface.page === input.page);
  const primary = surfaces.find((surface) => surface.frame === input.page.mainFrame());
  let domNodes = 0;
  let truncated = false;
  const textBudget = input.request.textBudgetBytes ?? DEFAULT_TEXT_BUDGET_BYTES;
  let textUsed = 0;

  for (const surface of surfaces) {
    if (!input.request.modes.includes('dom')) break;
    if (domNodes >= OBSERVATION_NODES_MAX) {
      truncated = true;
      break;
    }
    let collected: CollectedNode[];
    try {
      collected = (await surface.frame.evaluate(
        collectorSource(input.includeLinks === true)
      )) as CollectedNode[];
    } catch {
      // Detached/crashed frame between snapshot and evaluate: skip it, the
      // revision already moved so the next observation re-walks it.
      continue;
    }
    const nodes: DomObservationPart['nodes'] = [];
    let budgetCut = false;
    for (const node of collected) {
      if (domNodes + nodes.length >= OBSERVATION_NODES_MAX) {
        truncated = true;
        budgetCut = true;
        break;
      }
      const size =
        (node.name ? Math.min(node.name.length, NAME_MAX) : 0) + (node.href?.length ?? 0);
      if (textUsed + size > textBudget) {
        truncated = true;
        budgetCut = true;
        break;
      }
      textUsed += size;
      const entry = input.registry.registerElement(
        {
          frameToken: surface.frameToken,
          role: node.role,
          ...(node.name ? { name: node.name.slice(0, NAME_MAX) } : {}),
          ...(node.testId ? { stableFallback: `[data-testid="${node.testId}"]` } : {}),
          ...(node.structuralPath ? { structuralPath: node.structuralPath } : {})
        },
        revision
      );
      nodes.push({
        ref: entry.targetRef,
        role: node.role,
        ...(node.href ? { href: node.href } : {}),
        ...(node.name ? { name: node.name.slice(0, NAME_MAX) } : {}),
        ...(node.name && node.name.length > NAME_MAX ? { nameTruncated: true } : {}),
        ...(node.sensitive ? { sensitive: true } : {}),
        ...(node.valuePreview !== null
          ? {
              valuePreview: node.valuePreview.slice(0, VALUE_PREVIEW_MAX),
              ...(node.valuePreview.length > VALUE_PREVIEW_MAX ? { valueTruncated: true } : {})
            }
          : {}),
        actionable: node.actionable,
        ...(node.box ? { box: node.box } : {})
      });
    }
    if (nodes.length === 0 && !budgetCut) continue;
    parts.push({
      mode: 'dom',
      frameRef: `frame:${surface.frameToken}`,
      ...(surface.frame.url() ? { url: surface.frame.url().slice(0, 2_048) } : {}),
      nodes,
      truncated: budgetCut,
      ...(budgetCut && nodes.length > 0
        ? { continuation: { fromRef: nodes[nodes.length - 1]!.ref } }
        : {})
    });
    domNodes += nodes.length;
  }

  if (input.request.modes.includes('image')) {
    const image = await captureImagePart(input, newId, revision);
    if ('part' in image) parts.push(image.part);
    else truncated = true;
  }

  return {
    observationId: newId(),
    resourceId: input.envelope.binding.resourceId,
    activationId: input.envelope.binding.activationId,
    generation: input.envelope.binding.generation,
    capturedAt: new Date().toISOString(),
    revision,
    targetRef: primary ? `frame:${primary.frameToken}` : 'page:none',
    parts:
      parts.length > 0
        ? parts
        : [{ mode: 'dom', frameRef: 'frame:none', nodes: [], truncated: true }],
    truncated
  };
}

async function captureImagePart(
  input: ObserveInput,
  newId: () => string,
  revision: number
): Promise<{ part: ImageObservationPart } | { refused: string }> {
  if (revision !== input.registry.revision) return { refused: 'surface changed before capture' };
  const transformRevision = input.registry.transformRevision;
  const viewport = input.page.viewportSize() ?? { width: 1280, height: 800 };
  let bytes = await input.page.screenshot({ type: 'png' });
  let mimeType: 'image/png' | 'image/jpeg' = 'image/png';
  if (bytes.byteLength > OBSERVATION_IMAGE_MAX_BYTES) {
    bytes = await input.page.screenshot({ type: 'jpeg', quality: 70 });
    mimeType = 'image/jpeg';
  }
  if (revision !== input.registry.revision) return { refused: 'surface changed during capture' };
  const admitted = await admitMedia({
    ownerSubjectId: input.envelope.subjectId,
    runId: input.envelope.runId,
    mimeType,
    base64: bytes.toString('base64'),
    attachments: input.deps.attachments,
    limits: {
      ...defaultMediaLimits(),
      maxBytes: Math.max(defaultMediaLimits().maxBytes, OBSERVATION_IMAGE_MAX_BYTES + 1024)
    }
  });
  if (admitted.outcome === 'refused') return { refused: admitted.error.message };
  const scale = admitted.width > 0 ? admitted.width / Math.max(viewport.width, 1) : 1;
  return {
    part: {
      mode: 'image',
      attachmentRef: admitted.attachmentId,
      frameRef: `shot:${newId()}`,
      mimeType,
      byteSize: admitted.byteSize,
      widthPx: admitted.width,
      heightPx: admitted.height,
      transform: {
        transformRevision,
        origin: { x: 0, y: 0 },
        scale,
        rotation: '0',
        capturedWidthPx: admitted.width,
        capturedHeightPx: admitted.height,
        logicalWidth: viewport.width,
        logicalHeight: viewport.height
      }
    }
  };
}
