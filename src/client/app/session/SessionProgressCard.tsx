import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { CloseButton } from '@keeco/components/basic/Controls';
import { ChevronRight, FileDiff } from 'lucide-react';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import type { SessionProgressNotice } from './useSessionProgressNotices';

export function SessionProgressCard({
  notices,
  onOpen,
  onClose
}: {
  notices: SessionProgressNotice[];
  onOpen: (notice: SessionProgressNotice) => void;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  return (
    <section className="sess-changes-card" aria-label={interfaceCopy('产物与进展提示')}>
      <header>
        <h2>
          <FileDiff size={17} aria-hidden />
          {interfaceCopy('产物与进展')}
        </h2>
        <CloseButton
          className="sess-icon-button"
          label={interfaceCopy('收起进展提示')}
          iconSize={16}
          onClick={onClose}
        />
      </header>
      <div className="sess-changes-files" aria-live="polite">
        {notices.map((notice) => (
          <ConversationContentButton
            key={notice.key}
            kind="file"
            compact
            className="sess-file-card"
            aria-label={`${notice.title} ${notice.detail}`}
            onClick={() => onOpen(notice)}
          >
            <span className="sess-file-line">
              {notice.file ? (
                <FileTypeIcon name={notice.file.name} />
              ) : (
                <FileDiff size={17} aria-hidden />
              )}
              <span className="sess-file-text">
                <span className="sess-file-name">{notice.title}</span>
                <span className="sess-file-meta">{notice.detail}</span>
              </span>
              <ChevronRight size={15} className="sess-file-chevron" aria-hidden />
            </span>
          </ConversationContentButton>
        ))}
      </div>
    </section>
  );
}
