import { useFileBytesPreview } from '@keeco/shared/pluginUI/filePreviews';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, type ReactNode } from 'react';
import { CloudAlert, LockKeyhole } from 'lucide-react';
import type { FileEntry } from './FileEntries';
import {
  FilePreviewContent,
  filePreviewPresentation,
  useFilePreviewRead
} from './FilePreviewContent';
import { fileEntryKey } from '../../shared/pluginUI/fileNavigation';
import type { RegisterFileGuard } from '@keeco/shared/pluginUI/sessionWorkspace';
import { FileTabActions } from '@keeco/components/advanced/FileTabActions';
import { FileDownloadButton } from '@keeco/components/advanced/FileDownloadButton';
import { Button } from '@keeco/components/basic/Controls';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useFileReadOnlyPresentation } from '../../shared/hooks/useFileReadOnlyPresentation';

/** Shared preview-failure state: icon, title, reason and follow-up actions. */
export function FilePreviewFailure({
  denied = false,
  message,
  children
}: {
  denied?: boolean;
  message: string;
  children: ReactNode;
}) {
  return (
    <div className="file-preview-failure" role="alert">
      {denied ? <LockKeyhole size={26} aria-hidden /> : <CloudAlert size={26} aria-hidden />}
      <h2>{interfaceCopy(denied ? '无权预览' : '暂时无法预览')}</h2>
      <p>{message}</p>
      <div className="file-preview-failure-actions">{children}</div>
    </div>
  );
}

/** Non-editable files share the exact renderer used by the Files application. */
export function FilePreviewTab({
  entry,
  onClose,
  onReturn,
  actionsContainer,
  registerGuard
}: {
  entry: FileEntry;
  onClose: () => void;
  onReturn?: () => void;
  actionsContainer: HTMLElement | null;
  registerGuard?: RegisterFileGuard;
}) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const showReadOnly = useFileReadOnlyPresentation() && !mobile;
  const { failure, attempt, ready, onFailure, onRead, retry } = useFilePreviewRead(entry);
  const presentation = filePreviewPresentation(entry);
  const bytesViewer = useFileBytesPreview(entry.name, entry.mediaType, presentation.kind);
  const key = fileEntryKey(entry);
  const register = useCallback(
    (guard?: () => boolean | Promise<boolean>) => registerGuard?.(key, guard),
    [key, registerGuard]
  );
  return (
    <>
      {showReadOnly && !presentation.editor && !failure && (
        <p className="file-preview-mode">{interfaceCopy('只读')}</p>
      )}
      {!mobile && !presentation.editor && ready && (
        <FileTabActions
          container={actionsContainer}
          more={<FileDownloadButton share entry={entry} />}
        />
      )}
      {failure ? (
        <>
          {showReadOnly ? <p className="file-preview-mode">{interfaceCopy('只读')}</p> : null}
          <FilePreviewFailure denied={failure.access === 'denied'} message={failure.message}>
            <Button onClick={onReturn ?? onClose}>{interfaceCopy('返回文件列表')}</Button>
            {!failure.access &&
              (presentation.editor || bytesViewer || presentation.kind !== 'other') && (
                <Button onClick={retry}>{interfaceCopy('重试文件预览')}</Button>
              )}
          </FilePreviewFailure>
        </>
      ) : (
        <FilePreviewContent
          key={attempt}
          entry={entry}
          onClose={onClose}
          onFailure={onFailure}
          onRead={onRead}
          actionsContainer={actionsContainer}
          registerCloseGuard={register}
        />
      )}
    </>
  );
}
