import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import {
  OfficeComparisonSettings,
  useOfficeReferencePreview
} from '@keeco/plugins/documents/client/OfficeReferenceSettings';
import { Button, IconButton, Popover } from '@keeco/components/basic';
import { DisclosureChevron } from '@keeco/components/advanced/conversation/dsh/process-icons';
import { FileText, Presentation, Sheet, X } from 'lucide-react';
import type { SessionDocumentReference } from '@keeco/contracts';
import { sameOfficeSelection } from '@keeco/plugins/documents/client/api/office';
import { type OfficeSelection } from '@keeco/shared/api/types/office';

const selectionNames: Record<string, string> = {
  get docx() {
    return interfaceCopy('文档选区');
  },
  get xlsx() {
    return interfaceCopy('表格选区');
  },
  get pptx() {
    return interfaceCopy('幻灯片选区');
  },
  get pdf() {
    return interfaceCopy('PDF 选区');
  }
};
/** Staged document context belongs inside the message composer, beside the
 * request it qualifies. Source and permissions stay available on demand. */
export function SessionDocumentReferences({
  references,
  disabled,
  activeSelection,
  onFocus,
  onCompare,
  onRemove
}: {
  references: SessionDocumentReference[];
  disabled?: boolean;
  activeSelection?: OfficeSelection;
  onFocus: (selection: OfficeSelection) => void;
  onCompare?: (sourceId?: string) => void;
  onRemove: (reference: SessionDocumentReference) => void;
}) {
  useInterfaceLanguage();
  const [expanded, setExpanded] = useState(false);
  const { request: preview } = useOfficeReferencePreview();
  const region = useRef<HTMLElement>(null);
  useEffect(() => {
    region.current
      ?.querySelector<HTMLElement>('.office-reference-pulse')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [preview]);
  if (!references.length) return null;
  const previewIndex = preview
    ? references.findIndex((reference) =>
        sameOfficeSelection(reference.selection, preview.selection)
      )
    : -1;
  const shown = expanded
    ? references
    : previewIndex >= 0 && previewIndex < references.length - 3
      ? [references[previewIndex]!, ...references.slice(-2)]
      : references.slice(-3);
  const groupNotes = [
    ...new Map(
      references.flatMap((reference) =>
        reference.annotations
          .filter((annotation) => annotation.selections?.length)
          .map((annotation) => [annotation.id, annotation] as const)
      )
    ).values()
  ];
  return (
    <section
      ref={region}
      className="sess-document-references"
      aria-label={interfaceCopy('引用的文档范围')}
    >
      {references.length > 1 ? (
        <div className="sess-document-reference-summary">
          <span>
            {references.length} {interfaceCopy(' 个引用')}
            {references.some((entry) => entry.annotations.length)
              ? interfaceCopy(' · 批注随消息发送')
              : ''}
          </span>
          {references.length > 3 ? (
            <Button
              type="text"
              htmlType="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded
                ? interfaceCopy('收起')
                : interfaceCopy('展开全部 {{v0}} 项', { v0: references.length })}
              <DisclosureChevron expanded={expanded} size={12} />
            </Button>
          ) : null}
        </div>
      ) : null}
      {onCompare ? (
        <OfficeComparisonSettings
          references={references}
          disabled={disabled}
          onChange={onCompare}
        />
      ) : null}
      {groupNotes.map((annotation) => (
        <div className="sess-document-reference-group-note" key={annotation.id}>
          <small>
            {
              references.filter((reference) =>
                reference.annotations.some((note) => note.id === annotation.id)
              ).length
            }{' '}
            {interfaceCopy('处引用 · 同一条批注')}
          </small>
          <p>{annotation.text}</p>
        </div>
      ))}
      <div className="sess-document-reference-rows">
        {shown.map((reference) => {
          const { selection, annotations } = reference;
          const Icon =
            selection.format === 'xlsx'
              ? Sheet
              : selection.format === 'pptx'
                ? Presentation
                : FileText;
          const active = activeSelection && sameOfficeSelection(selection, activeSelection);
          return (
            <div
              className={`sess-document-reference-row${active ? ' is-active' : ''}${preview && sameOfficeSelection(selection, preview.selection) ? ' office-reference-pulse' : ''}`}
              key={JSON.stringify(selection)}
            >
              <Popover
                trigger={['hover', 'focus']}
                mouseEnterDelay={0.35}
                placement="topLeft"
                content={
                  <div className="sess-document-source-preview">
                    <strong>
                      <Icon size={14} aria-hidden />
                      {selection.name}
                    </strong>
                    <span>{selection.label}</span>
                  </div>
                }
              >
                <Button
                  type="text"
                  htmlType="button"
                  className="sess-document-source-chip"
                  data-format={selection.format}
                  aria-label={interfaceCopy('定位引用 {{v0}} · {{v1}}', {
                    v0: selection.name,
                    v1: selection.label
                  })}
                  onClick={() => onFocus(selection)}
                >
                  <Icon size={13} aria-hidden />
                  <span>{selectionNames[selection.format] ?? interfaceCopy('文本选区')}</span>
                </Button>
              </Popover>
              <div className="sess-document-reference-idea">
                {annotations.some((annotation) => !annotation.selections?.length) ? (
                  annotations
                    .filter((annotation) => !annotation.selections?.length)
                    .map((annotation) => <p key={annotation.id}>{annotation.text}</p>)
                ) : (
                  <span title={selection.label}>{selection.label || selection.name}</span>
                )}
              </div>
              <IconButton
                type="text"
                htmlType="button"
                className="sess-document-reference-remove"
                label={interfaceCopy('移除文档引用 {{v0}}', { v0: selection.label })}
                icon={<X size={16} aria-hidden />}
                disabled={disabled}
                onClick={() => onRemove(reference)}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}
