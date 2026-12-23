import { GalleryViewer, type GalleryPhoto } from './SessionImageGallery';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import { attachmentDownloadUrl, SessionMediaFile } from './SessionMedia';
import { singleImageFit } from '@keeco/components/advanced/conversation/dsh/single-image-fit';
import { useRemoteSession } from './SessionAccess';
import { attachmentReadFailure } from './sessionReadRecovery';
import { createRemoteSessionAttachments } from '../plugins/sessionTransport';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getAgentAttachment, readAgentAttachmentBlob } from '../../shared/api/agentAttachments';
import type { AgentAttachmentView } from '../../shared/api/types';
import { FilePreviewDialog } from '../workspace/FilePreviewDialog';
import { useFileOpen } from '../../shared/pluginUI/fileNavigation';
import type { FileEntry } from '../workspace/FileEntries';
import { artifactImageType, artifactKind } from '../../shared/domain/artifactPayload';

const THUMBNAIL_LIMIT = 4 * 1024 * 1024;

function useThumbnail(
  attachmentId: string | undefined,
  digest: string | undefined,
  mediaType?: string,
  readBlob: typeof readAgentAttachmentBlob = readAgentAttachmentBlob
): { url?: string; error?: string } {
  const [state, setState] = useState<{ url?: string; error?: string }>({});
  useEffect(() => {
    if (!attachmentId) {
      setState({});
      return;
    }
    const controller = new AbortController();
    let url: string | undefined;
    setState({});
    void readBlob(attachmentId, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(mediaType ? new Blob([blob], { type: mediaType }) : blob);
        setState({ url });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setState({ error: attachmentReadFailure(error, '') });
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [attachmentId, digest, mediaType, readBlob]);
  return state;
}

function attachmentEntry(attachment: AgentAttachmentView): FileEntry {
  return {
    id: attachment.id,
    kind: 'attachment',
    name: attachment.name,
    mediaType: attachment.mediaType,
    sizeBytes: attachment.sizeBytes,
    preview: attachment.originalFile ? undefined : attachment.preview,
    version: null,
    updatedAt: ''
  };
}
export function SessionAttachmentPreview({
  attachment,
  onClose,
  purpose = 'file'
}: {
  attachment: AgentAttachmentView;
  onClose: () => void;
  purpose?: 'input' | 'file';
}) {
  const remote = useRemoteSession();
  const transport = useMemo(
    () => (remote ? createRemoteSessionAttachments(remote) : undefined),
    [remote]
  );
  const localOpen = useFileOpen();
  // Inspecting a pending input must return to its composer, without opening
  // a workspace tab or exposing delivery actions for the user's own upload.
  const openFile = remote || purpose === 'input' ? null : localOpen;
  const source = useMemo(
    () =>
      transport
        ? {
            read: (signal: AbortSignal) => transport.readBlob(attachment.id, signal),
            download: (signal?: AbortSignal) =>
              transport.download(attachment.id, attachment.name, signal)
          }
        : undefined,
    [transport, attachment.id, attachment.name]
  );
  const request = useRef('');
  const guard = useRef<(() => boolean | Promise<boolean>) | undefined>(undefined);
  useEffect(() => {
    if (!openFile || request.current === attachment.id) return;
    request.current = attachment.id;
    openFile(attachmentEntry(attachment));
    onClose();
  }, [attachment, openFile, onClose]);
  if (openFile) return null;
  return (
    <FilePreviewDialog
      purpose={purpose}
      entry={attachmentEntry(attachment)}
      source={source}
      onClose={async () => {
        if ((await guard.current?.()) !== false) onClose();
      }}
      registerCloseGuard={(value) => {
        guard.current = value;
      }}
    />
  );
}

type RegisterImage = (id: string, photo?: GalleryPhoto) => void;

export function SessionAttachmentGroup({ ids }: { ids: string[] }) {
  const [images, setImages] = useState<Record<string, GalleryPhoto>>({});
  const [selected, select] = useState<string>();
  const registerImage: RegisterImage = useCallback((id, photo) => {
    setImages((previous) => {
      if (!photo && !previous[id]) return previous;
      const next = { ...previous };
      if (photo) next[id] = photo;
      else delete next[id];
      return next;
    });
  }, []);
  const photos = ids.flatMap((id) => (images[id] ? [images[id]!] : []));
  const grouped = photos.length > 1;
  const index = photos.findIndex((photo) => photo.id === selected);
  return (
    <div
      className="sess-attachments"
      aria-label={copy('消息附件')}
      data-gallery={grouped || undefined}
    >
      {ids.map((id, i) => (
        <SessionAttachment
          key={id + i}
          attachmentId={id}
          registerImage={registerImage}
          onBrowse={grouped ? select : undefined}
        />
      ))}
      {grouped && index >= 0 && (
        <GalleryViewer
          photos={photos}
          index={index}
          select={(i) => select(photos[i]?.id)}
          close={() => select(undefined)}
        />
      )}
    </div>
  );
}

/** Attachment names and bytes come from the authorized attachment endpoint. */
export function SessionAttachment({
  attachmentId,
  expectedContent,
  registerImage,
  onBrowse,
  presentation
}: {
  attachmentId: string;
  presentation?: 'single-image';
  registerImage?: RegisterImage;
  onBrowse?: ((id: string) => void) | undefined;
  expectedContent?: Pick<AgentAttachmentView, 'contentDigest' | 'sizeBytes' | 'mediaType'>;
}) {
  const { contentDigest, sizeBytes, mediaType } = expectedContent ?? {};
  const remote = useRemoteSession();
  const transport = useMemo(
    () => (remote ? createRemoteSessionAttachments(remote) : undefined),
    [remote]
  );
  const localOpen = useFileOpen();
  const openFile = remote ? null : localOpen;
  const [attachment, setAttachment] = useState<AgentAttachmentView>();
  const [failure, setFailure] = useState<string>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    let original = false;
    let reading = false;
    setAttachment(undefined);
    setFailure(undefined);
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const value = await (transport
          ? transport.get(attachmentId)
          : getAgentAttachment(attachmentId));
        if (!active) return;
        if (
          contentDigest &&
          (value.id !== attachmentId ||
            value.mediaType !== mediaType ||
            ((!value.originalFile || transport) &&
              (value.contentDigest.replace(/^sha256:/, '') !== contentDigest ||
                value.sizeBytes !== sizeBytes)))
        ) {
          setAttachment(undefined);
          setFailure('附件不可读取');
          return;
        }
        if (value.originalFile && !original && !transport) {
          original = true;
          window.addEventListener('focus', refresh);
          document.addEventListener('visibilitychange', refresh);
        }
        setFailure(undefined);
        setAttachment(value);
      } catch (error) {
        if (active) {
          setAttachment(undefined);
          setFailure(attachmentReadFailure(error, '附件不可读取'));
        }
      } finally {
        reading = false;
      }
    };
    const refresh = () => {
      if (!document.hidden) void read();
    };
    void read();
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [attachmentId, transport, contentDigest, sizeBytes, mediaType]);
  const kind = attachment ? artifactKind(attachment.name, attachment.mediaType) : 'other';
  const thumbnail =
    !!attachment && (kind === 'image' || kind === 'svg') && attachment.sizeBytes <= THUMBNAIL_LIMIT;
  const { url, error: previewError } = useThumbnail(
    thumbnail ? attachment.id : undefined,
    thumbnail ? attachment.contentDigest : undefined,
    thumbnail ? artifactImageType(attachment.name, attachment.mediaType) : undefined,
    transport?.readBlob
  );
  const image = kind === 'image' || kind === 'svg';
  useEffect(() => {
    if (!registerImage || !attachment || !image || previewError) return;
    registerImage(attachmentId, {
      id: attachment.id,
      src: attachmentDownloadUrl(attachment.id),
      caption: attachment.name,
      sizeBytes: attachment.sizeBytes,
      ...(attachment.originalFile && { contentDigest: attachment.contentDigest }),
      ...(url && !attachment.originalFile ? { previewUrl: url } : {})
    });
    return () => registerImage(attachmentId);
  }, [registerImage, attachment, attachmentId, image, previewError, url]);
  const openAttachment = () => {
    if (attachment && image && onBrowse) onBrowse(attachment.id);
    else if (attachment && openFile) openFile(attachmentEntry(attachment));
    else setOpen(true);
  };
  const preview = open && attachment && (
    <SessionAttachmentPreview attachment={attachment} onClose={() => setOpen(false)} />
  );
  if (attachment && kind !== 'image' && kind !== 'svg') {
    return (
      <>
        <SessionMediaFile
          key={attachment.id}
          media={{
            artifactId: attachment.id,
            mediaType: attachment.mediaType,
            fileName: attachment.name,
            sizeBytes: attachment.sizeBytes
          }}
          title={attachment.name}
          onOpen={openAttachment}
        />
        {preview}
      </>
    );
  }
  return (
    <>
      <ConversationContentButton
        kind="attachment"
        className={onBrowse && image ? 'sess-attachment sess-gallery-tile' : 'sess-attachment'}
        data-visual={url ? true : undefined}
        disabled={!attachment || !!previewError}
        onClick={openAttachment}
      >
        {url ? (
          <img
            className="sess-attachment-thumb"
            src={url}
            alt=""
            onLoad={
              presentation === 'single-image'
                ? ({ currentTarget: image }) => {
                    const fit = singleImageFit({
                      width: image.naturalWidth,
                      height: image.naturalHeight
                    });
                    Object.assign(image.style, {
                      width: `${fit.width}px`,
                      height: `${fit.height}px`,
                      objectPosition: fit.objectPosition
                    });
                  }
                : undefined
            }
          />
        ) : (
          <FileTypeIcon name={attachment?.name ?? ''} mediaType={attachment?.mediaType} />
        )}
        <span className="sess-attachment-name" title={attachment?.name}>
          {previewError || attachment?.name || failure || '正在读取附件…'}
        </span>
      </ConversationContentButton>
      {preview}
    </>
  );
}
