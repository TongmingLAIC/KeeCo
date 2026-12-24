import type { FileEditorProps } from '@keeco/shared/pluginUI/filePreviews';
import { OfficePreviewSurface } from './OfficePreview';
import { OfficeReadOnlyPreview } from './OfficeReadOnlyPreview';

export default function OfficeFilePreview({
  entry,
  purpose,
  onClose,
  onFailure,
  registerCloseGuard,
  actionsContainer
}: FileEditorProps) {
  const file = {
    documentId: entry.kind === 'document' ? entry.id : undefined,
    attachmentId: entry.kind === 'attachment' ? entry.id : undefined,
    name: entry.name,
    onLoadFailure: onFailure
  };
  return purpose === 'input' ? (
    <OfficeReadOnlyPreview {...file} />
  ) : (
    <OfficePreviewSurface
      {...file}
      onClose={onClose}
      agentEditing={false}
      registerCloseGuard={registerCloseGuard}
      actionsContainer={actionsContainer}
      docked
    />
  );
}
