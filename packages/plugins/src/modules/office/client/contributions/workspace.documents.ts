import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { DocumentActions } from '@keeco/shared/pluginUI/fileActions';
import { NewDocumentButton } from '../NewDocumentButton';
import { downloadFileEntry } from '../FileDownloadButton';

export default {
  value: { NewDocumentButton, downloadFileEntry }
} satisfies Contribution<DocumentActions>;
