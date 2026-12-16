import { useEffect, useRef, useState } from 'react';
import { Modal } from '@keeco/components/basic';
import { MultilineInput } from '@keeco/components/basic/TextFields';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useDocumentOperationMode } from '@keeco/shared/systemAppearance/documentOperationMode';
import type {
  OfficeModificationAnnotation,
  OfficeProposalSummary,
  OfficeReviewScope,
  OfficeSelection
} from '@keeco/shared/api/types/office';
import {
  officeAnnotationMatches,
  officeAnnotationSelections,
  prepareOfficeAnnotation,
  sameOfficeSelection
} from '@keeco/plugins/documents/client/api/office';
import { officeAgentGrant } from './officeAgentContext';
import type { OfficeProposalReviewState } from './OfficeDocumentEditor';
import { DocumentOperationSettings, useOfficeDraftControls } from './OfficeReferenceSettings';

function scopeLabel(scope: OfficeReviewScope, review: OfficeProposalReviewState) {
  const before = review.before;
  if (scope.sheetId) {
    const sheet = before?.sheets?.find((item) => item.sheetId === scope.sheetId);
    return [sheet?.name || scope.sheetId, scope.range || scope.cell].filter(Boolean).join(' · ');
  }
  if (scope.blockId) {
    const block = before?.blocks?.find((item) => item.blockId === scope.blockId);
    const text = [...(block?.text ?? '')].slice(scope.startCharacter, scope.endCharacter).join('');
    return text.trim().slice(0, 80) || scope.blockId;
  }
  if (scope.slideId) {
    const slides = before?.slides ?? [];
    const index = slides.findIndex((item) => item.slideId === scope.slideId);
    const element = slides[index]?.elements.find((item) => item.elementId === scope.elementId);
    const page = index < 0 ? scope.slideId : interfaceCopy('第 {{v0}} 页', { v0: index + 1 });
    return [page, element?.name || scope.elementId].filter(Boolean).join(' · ');
  }
  return interfaceCopy('整份文档');
}

function proposalTargets(
  review: OfficeProposalReviewState,
  proposal: OfficeProposalSummary,
  name: string,
  annotations: OfficeModificationAnnotation[]
) {
  const scopes = proposal.reviewScopes ?? [];
  const targets: OfficeSelection[] = [];
  const originals = new Set<OfficeModificationAnnotation>();
  if (!name || !scopes.length || proposal.baseVersion !== review.version) return;
  for (const scope of scopes) {
    if (
      scope.documentId !== review.documentId ||
      scope.format !== review.format ||
      scope.version !== review.version ||
      scope.digest !== review.digest
    )
      return;
    const target = {
      ...officeAgentGrant({ ...scope, name, label: '' }),
      name,
      label: scopeLabel(scope, review)
    };
    for (const source of scope.reviewAnnotations ?? []) {
      const note = annotations.find((item) => item.id === source.id);
      if (
        !note ||
        note.status !== 'open' ||
        note.updatedAt !== source.updatedAt ||
        !officeAnnotationMatches(note, target)
      )
        return;
      originals.add(note);
      if (sameOfficeSelection(note.selection, target))
        target.label = note.selection.label || target.label;
    }
    if (!targets.some((item) => sameOfficeSelection(item, target))) targets.push(target);
  }
  // A multi-paragraph comment carries every original range with it.
  for (const note of originals) {
    if (
      !officeAnnotationSelections(note).every((item) =>
        scopes.some(
          (scope) =>
            sameOfficeSelection(item, scope) &&
            scope.reviewAnnotations?.some(
              (source) => source.id === note.id && source.updatedAt === note.updatedAt
            )
        )
      )
    )
      return;
  }
  return { targets, originals: [...originals] };
}

export function OfficeProposalFeedback({
  review,
  proposal,
  name,
  annotations,
  capacity,
  pendingDraft,
  open,
  onClose,
  onStage
}: {
  review: OfficeProposalReviewState;
  proposal: OfficeProposalSummary;
  name: string;
  annotations: OfficeModificationAnnotation[];
  capacity: number;
  pendingDraft: boolean;
  open: boolean;
  onClose: () => void;
  onStage: (
    created: OfficeModificationAnnotation[],
    originals: OfficeModificationAnnotation[]
  ) => void;
}) {
  useInterfaceLanguage();
  const controls = useOfficeDraftControls();
  const [mode] = useDocumentOperationMode(controls?.subjectId);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const plan = open ? proposalTargets(review, proposal, name, annotations) : undefined;
  const references = controls?.references ?? [];
  const sameDocument = references.filter((item) => item.selection.documentId === review.documentId);
  const overlaps = references.filter((item) =>
    plan?.targets.some((target) => sameOfficeSelection(item.selection, target))
  );
  const blocked = !plan
    ? interfaceCopy('原批注或引用已变化，请在文档中重新选择范围并添加批注。')
    : mode === 'suggest' && sameDocument.some((item) => item.intent === 'analyze')
      ? interfaceCopy('草稿中已有此文档的只读引用，请先移除后再要求调整。')
      : plan.targets.length > capacity
        ? interfaceCopy('批注数量已达上限，请先清理不再需要的批注。')
        : sameDocument.some(
              (item) =>
                item.selection.version !== review.version || item.selection.digest !== review.digest
            ) ||
            references.length - overlaps.length + plan.targets.length > 16 ||
            overlaps.some((item) =>
              item.annotations.some(
                (note) =>
                  !plan.originals.some(
                    (source) =>
                      source.id === note.id &&
                      source.updatedAt === note.updatedAt &&
                      source.text === note.text
                  )
              )
            )
          ? interfaceCopy('请先整理草稿中的引用，避免覆盖已有批注或超出 16 处引用。')
          : '';
  const enabled = Boolean(
    open &&
    plan &&
    controls &&
    !controls.disabled &&
    !pendingDraft &&
    !blocked &&
    !review.dirty &&
    !review.locked &&
    mode === 'suggest' &&
    reason.trim()
  );
  const current = useRef({ enabled, onStage });
  current.current = { enabled, onStage };
  const pending = useRef(false);
  useEffect(
    () => () => {
      current.current.enabled = false;
    },
    []
  );
  const submit = async () => {
    if (!plan || !enabled || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      const created = await Promise.all(
        plan.targets.map((target) => prepareOfficeAnnotation(target, reason.trim()))
      );
      if (
        !current.current.enabled ||
        new Set(created.map((note) => note.id)).size !== created.length ||
        created.some(
          (note, index) =>
            note.status !== 'open' ||
            note.text !== reason.trim() ||
            annotations.some((existing) => existing.id === note.id) ||
            !sameOfficeSelection(note.selection, plan.targets[index]!) ||
            officeAnnotationSelections(note).length !== 1 ||
            !officeAnnotationMatches(note, plan.targets[index]!)
        )
      )
        throw new Error();
      current.current.onStage(created, plan.originals);
      setReason('');
    } catch {
      setError(interfaceCopy('未能核对批注，提案未退回。请确认文档版本后重试。'));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  const submitLabel = interfaceCopy('退回并加入草稿');
  return (
    <Modal
      open={open}
      title={interfaceCopy('要求调整')}
      okText={submitLabel}
      okButtonProps={{ disabled: !enabled, 'aria-label': submitLabel, 'aria-busy': saving }}
      confirmLoading={saving}
      onOk={() => void submit()}
      onCancel={() => {
        if (!saving) onClose();
      }}
      destroyOnHidden
    >
      <div className="office-proposal-feedback">
        <strong>{name}</strong>
        {plan && (
          <div className="office-proposal-feedback-context">
            <small>{plan.targets.map((target) => target.label).join(' · ')}</small>
            {plan.originals.map((note) => (
              <p key={note.id}>{note.text}</p>
            ))}
          </div>
        )}
        <label>
          {interfaceCopy('调整意见')}
          <MultilineInput
            autoFocus
            value={reason}
            maxLength={1000}
            rows={4}
            disabled={saving}
            onChange={(event) => {
              setReason(event.target.value);
              setError('');
            }}
            placeholder={interfaceCopy('哪些内容需要重做？请写明希望保留或改变的部分。')}
          />
        </label>
        {mode !== 'suggest' && controls && (
          <DocumentOperationSettings
            subjectId={controls.subjectId}
            disabled={saving || controls.disabled}
          />
        )}
        {blocked || error ? (
          <StatusNotice tone="error" role="alert">
            {blocked || error}
          </StatusNotice>
        ) : (
          <small>
            {mode === 'suggest'
              ? interfaceCopy(
                  '退回整份提案，原文保持不变。原批注和新意见会加入会话草稿，由你检查后发送。'
                )
              : interfaceCopy('请切换为「先看建议」，以便核对下一次修改。')}
          </small>
        )}
      </div>
    </Modal>
  );
}
