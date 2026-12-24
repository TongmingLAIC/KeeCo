import type { RecordedTool } from './recordedTool';
import type { FilePreviewPlugin } from './filePreviews';
import type { SessionResources } from './sessionResources';

export interface SessionPresentation {
  tools?: readonly RecordedTool[];
  files?: FilePreviewPlugin;
  resources?: SessionResources;
  submissionErrors?: Readonly<Record<string, string>>;
}
