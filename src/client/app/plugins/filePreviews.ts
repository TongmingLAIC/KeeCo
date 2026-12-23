import { uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import { sessionPresentations } from './sessionPresentations';
import type { FileEntry } from '@keeco/shared/api/types/files';
import type {
  FileBytesPreviewResolver,
  FilePreviewPlugin
} from '@keeco/shared/pluginUI/filePreviews';

// Only shipped adapters may receive the session-bound request transport.
const previews: readonly FilePreviewPlugin[] = sessionPresentations.flatMap(
  (plugin) => plugin.files ?? []
);

export const fileBytesPreviewFor: FileBytesPreviewResolver = (name, mediaType, kind) => {
  for (const plugin of previews) {
    const viewer = plugin.bytes?.(name, mediaType, kind);
    if (viewer) return viewer;
  }
};

export function fileEditorFor(entry: FileEntry, kind: string) {
  return previews.find((plugin) => plugin.editor?.matches(entry, kind))?.editor;
}

const branding = uniqueEntries(
  'session.presentation.files.branding',
  previews.flatMap((plugin) => Object.entries(plugin.branding ?? {}))
);
const extensions = uniqueEntries(
  'session.presentation.files.tabExtensions',
  [...branding].flatMap(([kind, details]) =>
    (details.tabExtensions ?? []).map((extension) => [extension.toLowerCase(), kind] as const)
  )
);
const snapshots = uniqueEntries(
  'session.presentation.files.snapshot',
  previews.flatMap(({ snapshot }) => snapshot?.kinds.map((kind) => [kind, snapshot] as const) ?? [])
);

export function fileBrandingFor(kind: string) {
  return branding.get(kind);
}

export function snapshotViewerFor(kind: string) {
  return snapshots.get(kind);
}

export function tabFileType(name: string) {
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase();
  return extension ? extensions.get(extension) : undefined;
}
