import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { getAgentAttachment } from '../../shared/api/agentAttachments';
import type { AgentAttachmentView } from '../../shared/api/types';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import { SessionAttachmentPreview } from './SessionAttachment';
import { useRemoteSession } from './SessionAccess';
import { createRemoteSessionAttachments } from './remoteSessionAttachments';
import {
  AttachmentDownload,
  attachmentDownloadUrl,
  SessionImage,
  SessionMediaFile,
  type DeliveryMedia
} from './SessionMedia';
import { SessionImageGallery } from './SessionImageGallery';
import SessionMessageText from './SessionMessageText';
import { DeliveryDocument, deliveryPublication, type LocalDelivery } from './DeliveryDocument';

/** Only host delivery events and authorized attachment references produce players. */
export function PluginDeliveryMessage({
  title,
  text,
  media,
  localDelivery,
  document
}: {
  title: string;
  text: string;
  media?: DeliveryMedia & {
    operation?: string;
    packageKey?: string;
    installationId?: string;
    subscriptionPlanId?: string;
    partial?: boolean;
  };
  localDelivery?: LocalDelivery;
  /** The structured copy of the delivered document, when the plugin supplied one. */
  document?: unknown;
}) {
  const remote = useRemoteSession();
  const [preview, setPreview] = useState<AgentAttachmentView>();
  const [error, setError] = useState('');
  const publication = deliveryPublication(document);
  const typedFile = media?.mediaType && media.mediaType !== 'text/markdown' ? media : undefined;
  const evidenceUrl = media?.evidenceId && attachmentDownloadUrl(media.evidenceId);
  const footer =
    typedFile?.fileName &&
    `[${typedFile.mediaType === 'video/mp4' ? '下载视频' : '下载附件'}](${attachmentDownloadUrl(typedFile.artifactId)})` +
      (evidenceUrl ? ` · [来源证据](${evidenceUrl})` : '');
  const body =
    footer && (text === footer || text.endsWith('\n\n' + footer))
      ? text.slice(0, -footer.length).trimEnd()
      : text;
  const renderFile = (file: DeliveryMedia) =>
    file.mediaType?.startsWith('image/') ? (
      <SessionImage
        key={file.artifactId}
        src={attachmentDownloadUrl(file.artifactId)}
        caption={file.fileName ?? title}
      />
    ) : (
      <SessionMediaFile
        key={file.artifactId}
        media={file}
        title={title}
        onOpen={async () => {
          try {
            setError('');
            setPreview(
              await (remote
                ? createRemoteSessionAttachments(remote).get(file.artifactId)
                : getAgentAttachment(file.artifactId))
            );
          } catch (err) {
            setError(err instanceof Error ? err.message : copy('附件无法打开'));
          }
        }}
      />
    );
  const attachments = (media?.attachments ?? []).filter(
    (file) => file.artifactId !== typedFile?.artifactId
  );
  const groupPrimary =
    !body && !evidenceUrl && typedFile?.mediaType?.startsWith('image/') ? typedFile : undefined;
  const groups: DeliveryMedia[][] = [];
  if (groupPrimary) groups.push([groupPrimary]);
  for (const file of attachments) {
    const last = groups.at(-1);
    if (file.mediaType?.startsWith('image/') && last?.[0]?.mediaType?.startsWith('image/'))
      last.push(file);
    else groups.push([file]);
  }
  if (publication) {
    // The publication shows the document's own pictures in place; the rest stay as delivered.
    const placed = new Set(
      publication.items.flatMap((item) => (item.image ? [item.image.artifactId] : []))
    );
    const rest = (media?.attachments ?? []).filter((file) => !placed.has(file.artifactId));
    return (
      <>
        <DeliveryDocument
          document={publication}
          title={title}
          {...(media ? { media } : {})}
          {...(localDelivery &&
          publication.kind === 'brief' &&
          media?.packageKey === 'knowledge-subscription' &&
          media.operation === 'knowledge.brief' &&
          media.partial === false &&
          media.mediaType === 'text/markdown' &&
          media.installationId &&
          media.evidenceId
            ? {
                brief: {
                  ...localDelivery,
                  installationId: media.installationId,
                  planId: media.subscriptionPlanId,
                  artifactId: media.artifactId
                }
              }
            : {})}
        />
        {rest.length > 0 && (
          <div className="sess-pub-extras">{rest.map((file) => renderFile(file))}</div>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {preview && (
          <SessionAttachmentPreview attachment={preview} onClose={() => setPreview(undefined)} />
        )}
      </>
    );
  }
  return (
    <section className="sess-message-bubble sess-delivery" aria-label={title}>
      {media?.name && <div className="sess-delivery-byline">{media.name}</div>}
      <h3>{title}</h3>
      {typedFile && !groupPrimary && renderFile(typedFile)}
      {body && (
        <SessionMessageText
          text={body}
          sourceListCards
          downloadFile={media?.mediaType === 'text/markdown' ? media : undefined}
        />
      )}
      {typedFile?.fileName && media?.evidenceId && evidenceUrl && !body.includes(evidenceUrl) && (
        <AttachmentDownload id={media.evidenceId}>{copy('来源证据')}</AttachmentDownload>
      )}
      {groups.map((files) =>
        files.length === 1 ? (
          renderFile(files[0]!)
        ) : (
          <SessionImageGallery
            key={files[0]!.artifactId}
            photos={files.map((file) => ({
              id: file.artifactId,
              src: attachmentDownloadUrl(file.artifactId),
              caption: file.fileName ?? title,
              ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes })
            }))}
          />
        )
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {preview && (
        <SessionAttachmentPreview attachment={preview} onClose={() => setPreview(undefined)} />
      )}
    </section>
  );
}
