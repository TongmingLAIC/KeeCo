import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  ConversationContentButton,
  ConversationFileSurface
} from '@keeco/components/advanced/ConversationContent';
/**
 * 统一 Session — a file produced in the conversation, as it appears in the
 * timeline. The card shows the revision delivered in its turn; images and SVG
 * show themselves; ordinary Office opens use the current document. Names come from
 * the authorized description, never prose.
 */

import { ChevronRight } from 'lucide-react';
import { useContext } from 'react';
import officeIcon from '@keeco/shared/assets/logos/office-document.svg';
import { formatFileSize } from '@keeco/shared/domain/fileMetadata';
import { DesktopSessionContext } from './SessionConversationPane';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import type { OpenSessionArtifact } from './useOpenSessionArtifact';
import {
  artifactImageType,
  artifactKind,
  artifactTypeLabel
} from '../../shared/domain/artifactPayload';
import { ArtifactIcon, useResourceDescription, useResourceObjectUrl } from './ArtifactPreview';
import type { SessionItemView } from './types';

const THUMBNAIL_LIMIT = 4 * 1024 * 1024;

export function ArtifactCard({
  item,
  onOpen,
  compact = false,
  list = false
}: {
  /** The artifact revision delivered in this turn. */
  item: Pick<SessionItemView, 'itemId' | 'sessionId' | 'payload'>;
  compact?: boolean;
  list?: boolean;
  onOpen?: OpenSessionArtifact;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const payload = (item.payload && typeof item.payload === 'object' ? item.payload : {}) as {
    resourceId?: string;
    versionRef?: string;
    state?: string;
  };
  const { resourceId, versionRef } = payload;
  const { description, failed, retry } = useResourceDescription(
    item.sessionId,
    resourceId,
    versionRef
  );
  const kind = artifactKind(description?.name, description?.mediaType);
  const desktopCard = useContext(DesktopSessionContext) && !list && !compact;
  const office = desktopCard && ['word', 'sheet', 'slides'].includes(kind);
  const visual =
    !list &&
    !!description &&
    (kind === 'image' || kind === 'svg') &&
    description.contentLength <= THUMBNAIL_LIMIT;
  const { url: imageUrl } = useResourceObjectUrl(
    item.sessionId,
    visual ? resourceId : undefined,
    versionRef,
    visual ? artifactImageType(description?.name, description?.mediaType) : undefined
  );
  const url = visual ? imageUrl : undefined;
  const name = description?.name || (failed ? '文件不可读取' : '文件');
  const meta = [
    description ? artifactTypeLabel(kind) : undefined,
    desktopCard && description && Number.isFinite(description.contentLength)
      ? formatFileSize(description.contentLength)
      : undefined,
    payload.state === 'stale' ? '待复核' : undefined
  ]
    .filter(Boolean)
    .join(' · ');
  const content = (
    <>
      {url ? (
        <span className="sess-file-thumb">
          <img src={url} alt="" />
        </span>
      ) : null}
      <span className="sess-file-line">
        <span className="sess-artifact-glyph" data-kind={kind}>
          {office ? <img src={officeIcon} alt="" /> : <ArtifactIcon kind={kind} size={16} />}
        </span>
        <span className="sess-file-text">
          <span className="sess-file-name">{name}</span>
          {meta ? <span className="sess-file-meta">{meta}</span> : null}
        </span>
        {onOpen && !failed ? (
          <ChevronRight size={desktopCard ? 18 : 15} className="sess-file-chevron" aria-hidden />
        ) : null}
      </span>
    </>
  );
  if (!onOpen || !resourceId || !versionRef || failed)
    return (
      <ConversationFileSurface
        compact={compact || list}
        className="sess-file-card"
        data-visual={url ? true : undefined}
      >
        {content}
        {failed && resourceId && versionRef && (
          <ControlButton type="text" onClick={retry}>
            {interfaceCopy('重试')}
          </ControlButton>
        )}
      </ConversationFileSurface>
    );
  return (
    <div data-item-id={item.itemId} className="sess-file-card-actions">
      <ConversationContentButton
        kind="file"
        compact={compact || list}
        className="sess-file-card"
        data-visual={url ? true : undefined}
        title={interfaceCopy('打开文件内容')}
        onClick={() => onOpen(resourceId, versionRef)}
      >
        {content}
      </ConversationContentButton>
    </div>
  );
}
