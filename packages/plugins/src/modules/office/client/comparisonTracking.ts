import {
  sessionDocumentReferencesSchema,
  type OfficeComparisonWatch,
  type SessionDocumentReference
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { sameOfficeSelectionLocation } from './api/office';
import { officeAgentGrant } from './officeAgentContext';

type Selection = SessionDocumentReference['selection'];

function position(selection: Selection) {
  if (selection.sheetId)
    return [selection.sheetId, selection.range ?? selection.cell].filter(Boolean).join(' · ');
  const location = [
    selection.blockId,
    selection.slideId,
    selection.elementId,
    selection.page && copy('第 {{v0}} 页', { v0: selection.page })
  ].filter(Boolean);
  if (selection.startCharacter !== undefined)
    location.push(`${selection.startCharacter}–${selection.endCharacter}`);
  return location.join(' · ') || copy('整份文档');
}

/** A watch contains locators only. Notes, selected text and attachment handles stay in the draft. */
export function trackingReferences(
  references: readonly SessionDocumentReference[]
): SessionDocumentReference[] {
  return references.map(({ selection, comparisonRole }) => ({
    selection: { ...officeAgentGrant(selection), name: selection.name, label: position(selection) },
    comparisonRole,
    intent: 'analyze',
    annotations: []
  }));
}

export function sameComparison(
  a: readonly SessionDocumentReference[],
  b: readonly SessionDocumentReference[]
) {
  const keys = (entries: readonly SessionDocumentReference[]) =>
    new Set(entries.map((entry) => entry.comparisonRole + ':' + entry.selection.documentId));
  const left = keys(a);
  const right = keys(b);
  return left.size === right.size && [...left].every((key) => right.has(key));
}

export function sameComparisonLocations(
  a: readonly SessionDocumentReference[],
  b: readonly SessionDocumentReference[]
) {
  return (
    sameComparison(a, b) &&
    a.length === b.length &&
    a.every(({ selection }) =>
      b.some((entry) => sameOfficeSelectionLocation(selection, entry.selection))
    )
  );
}

export function comparisonStatus(item: OfficeComparisonWatch) {
  const changed = new Set<string>();
  const heads = new Map(item.heads.map((head) => [head.documentId, head]));
  const latest: SessionDocumentReference[] = [];
  if (item.unavailable || !item.references.some((entry) => entry.comparisonRole === 'source'))
    return;
  for (const reference of trackingReferences(item.references)) {
    const { selection } = reference;
    const head = heads.get(selection.documentId);
    if (!head || head.format !== selection.format || head.version < selection.version) return;
    if (head.version !== selection.version || head.digest !== selection.digest)
      changed.add(selection.documentId);
    latest.push({
      ...reference,
      selection: { ...selection, version: head.version, digest: head.digest }
    });
  }
  const verified = sessionDocumentReferencesSchema.safeParse(latest);
  if (!verified.success) return;
  return { changed, latest: verified.data };
}

export function comparisonReviewPrompt() {
  return copy(
    '请按最新版本只读复核这些引用，列出差异、双方依据和对结论或行动的影响。位置有变或证据不足时请标明，勿推测旧值。'
  );
}
