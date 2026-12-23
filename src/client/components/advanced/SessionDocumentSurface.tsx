import { DocumentNavigationGuard } from './DocumentNavigationGuard';
import {
  useSessionDocuments,
  type DocumentPaneProps
} from '@keeco/shared/pluginUI/sessionDocuments';

export function SessionDocumentSurface(props: DocumentPaneProps) {
  const { Pane } = useSessionDocuments();
  if (Pane) return <Pane {...props} />;
  return props.canLeaveWorkspace ? (
    <DocumentNavigationGuard active canLeave={props.canLeaveWorkspace} />
  ) : null;
}
