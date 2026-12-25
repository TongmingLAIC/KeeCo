import { useFileBytesPreview } from '@keeco/shared/pluginUI/filePreviews';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Drawer, Modal } from '@keeco/components/basic';
import { MobileFileReader } from './MobileFileReader';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useRetainedPortal } from '../../shared/hooks/useRetainedPortal';
import { Button } from '@keeco/components/basic/Controls';
import {
  FilePreviewContent,
  filePreviewPresentation,
  useFilePreviewRead
} from './FilePreviewContent';
import {
  ContentLoadingBoundary,
  ContentLoadingIsolation
} from '@keeco/components/basic/ContentLoadingBoundary';
import type { FileEntry } from './FileEntries';
import { FileDownloadButton } from '@keeco/components/advanced/FileDownloadButton';
import { FilePreviewFailure } from './FilePreviewTab';
import { filePreviewByteLimit, filePreviewKind } from '../../shared/domain/artifactPayload';

export function FilePreviewDialog({
  entry,
  onClose,
  registerCloseGuard,
  source,
  purpose = 'file'
}: {
  purpose?: 'input' | 'file';
  source?: {
    read(signal: AbortSignal): Promise<Blob>;
    download(signal?: AbortSignal): Promise<void>;
  };
  entry: FileEntry;
  onClose: () => void;
  registerCloseGuard: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
}) {
  useInterfaceLanguage();
  const compact = useMobileForm();
  const retained = useRetainedPortal();
  const { failure, attempt, ready, onFailure, onRead, retry } = useFilePreviewRead(
    entry,
    source?.read
  );
  const presentation = filePreviewPresentation(entry);
  const { kind } = presentation;
  const editor = presentation.editor && !source;
  const oversizedAttachmentPreview =
    entry.kind === 'attachment' &&
    entry.sizeBytes !== undefined &&
    entry.sizeBytes > filePreviewByteLimit(filePreviewKind(entry.name, entry.mediaType));
  const bytesViewer = useFileBytesPreview(entry.name, entry.mediaType, kind);
  const unsupported = !editor && !bytesViewer && kind === 'other';
  const failed = failure?.message || (unsupported ? interfaceCopy('此文件格式目前无法渲染。') : '');
  const download = !compact && !editor && !oversizedAttachmentPreview && purpose === 'file' && (
    <FileDownloadButton share entry={entry} download={source?.download} />
  );
  const content = (
    <>
      {failed ? (
        <FilePreviewFailure denied={failure?.access === 'denied'} message={failed}>
          {!failure?.access &&
            (unsupported || failure?.retry === false ? (
              download
            ) : (
              <Button onClick={retry}>{interfaceCopy('重试文件预览')}</Button>
            ))}
        </FilePreviewFailure>
      ) : (
        <div className="file-preview-stage">
          <ContentLoadingBoundary
            loadingLabel={interfaceCopy('正在读取文件…')}
            loadingSize={40}
            resetKey={String(attempt)}
          >
            <FilePreviewContent
              purpose={purpose}
              key={attempt}
              entry={entry}
              readBlob={source?.read}
              onClose={onClose}
              registerCloseGuard={registerCloseGuard}
              onFailure={onFailure}
              onRead={onRead}
              actions={ready ? download : undefined}
            />
          </ContentLoadingBoundary>
        </div>
      )}
    </>
  );
  const shell = compact ? (
    <Drawer
      open
      placement="right"
      overlaySize="screen"
      closable={false}
      aria-label={entry.name}
      bodyLayout="canvas"
      rootClassName="file-preview-sheet"
      onClose={onClose}
      mask={{ closable: false }}
      destroyOnHidden
    >
      <MobileFileReader title={entry.name} backLabel={interfaceCopy('关闭')} onBack={onClose}>
        <div className="mobile-file-dialog" ref={retained.mount} />
      </MobileFileReader>
    </Drawer>
  ) : (
    <Modal
      open
      title={entry.name}
      overlaySize="full"
      className="file-preview-dialog"
      footer={null}
      onCancel={onClose}
      onOk={onClose}
      okText={interfaceCopy('知道了')}
      cancelButtonProps={{ style: { display: 'none' } }}
      mask={{ closable: false }}
      destroyOnHidden
    >
      <div ref={retained.mount} />
    </Modal>
  );
  return (
    <>
      {shell}
      {retained.render(<ContentLoadingIsolation>{content}</ContentLoadingIsolation>)}
    </>
  );
}
