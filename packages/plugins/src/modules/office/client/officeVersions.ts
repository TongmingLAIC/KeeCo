import type { OfficeDocument } from '@keeco/shared/api/types/office';

// A collaboration turn has one visible version. Receipts and references always pin an immutable save.
export function officeVersion(view: OfficeDocument, revision = view.version) {
  let version = revision;
  for (const group of view.result?.collaborationVersions ?? []) {
    if (group.first >= revision) break;
    version -= Math.min(revision, group.last) - group.first;
  }
  return version;
}

export function savedRevision(view: OfficeDocument, version: number) {
  let revision = version;
  for (const group of view.result?.collaborationVersions ?? []) {
    if (group.first > revision) break;
    revision += group.last - group.first;
  }
  return revision;
}
