import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useState, type ReactNode } from 'react';
import { AlertCircle } from 'lucide-react';
import type { FileEntry } from './FileEntries';
import { FilePreviewContent, filePreviewPresentation } from './FilePreviewContent';
import { fileEntryKey } from '../../shared/pluginUI/fileNavigation';
import type { RegisterFileGuard } from '@keeco/plugins/projects/client/workspace/ProjectFileEditor';
import { FileTabActions } from '@keeco/plugins/documents/client/FileTabActions';
import { FileDownloadButton } from '@keeco/plugins/documents/client/FileDownloadButton';
import { Button } from '@keeco/components/basic/Controls';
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
      <AlertCircle size={20} aria-hidden />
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
  const readOnly = useFileReadOnlyPresentation();
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const presentation = filePreviewPresentation(entry);
  const key = fileEntryKey(entry);
  const register = useCallback(
    (guard?: () => boolean | Promise<boolean>) => registerGuard?.(key, guard),
    [key, registerGuard]
  );
  return (
    <>
      {readOnly && !presentation.office && (
        <p className="file-preview-mode">{interfaceCopy('只读')}</p>
      )}
      {!presentation.office && !failure && (
        <FileTabActions
          container={actionsContainer}
          more={<FileDownloadButton share entry={entry} />}
        />
      )}
      {failure ? (
        <>
          {readOnly ? <p className="file-preview-mode">{interfaceCopy('只读')}</p> : null}
          <FilePreviewFailure
            denied={failure.startsWith(interfaceCopy('访问权限已撤销'))}
            message={failure}
          >
            <Button onClick={onReturn ?? onClose}>{interfaceCopy('返回文件列表')}</Button>
            {!failure.startsWith(interfaceCopy('访问权限已撤销')) &&
              presentation.kind !== 'other' && (
                <Button
                  onClick={() => {
                    setFailure('');
                    setAttempt((value) => value + 1);
                  }}
                >
                  {interfaceCopy('重试文件预览')}
                </Button>
              )}
          </FilePreviewFailure>
        </>
      ) : (
        <FilePreviewContent
          key={attempt}
          entry={entry}
          onClose={onClose}
          onFailure={setFailure}
          actionsContainer={actionsContainer}
          registerCloseGuard={register}
        />
      )}
    </>
  );
}
