import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Quote, X } from 'lucide-react';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  SessionComposerIntegrationProvider,
  type ComposerIntegrationProps,
  type ComposerBinding,
  type ComposerStorage
} from '@keeco/shared/pluginUI/sessionComposerIntegration';
import { validDocumentComparison, type SessionDocumentReference } from '@keeco/contracts';
import {
  extendComparison,
  isPdfSourceRange,
  officeComparisonPrompt,
  officeDraftReferences,
  setComparisonSource
} from './officeAgentContext';
import {
  materialDraftSchema,
  materialDraftPrompt,
  prepareMaterialDraft,
  templateDraftOwner,
  type MaterialDraft
} from './materialDraft';
import { TemplateDraftDialog } from './TemplateDraftDialog';
import { usePendingOfficeQuote } from './OfficeWritingFeedback';
import { sameOfficeSelection } from './api/office';
import { useOfficePreview, OfficeConversationReview } from './OfficePreview';
import { useDocumentCollaborationSync } from './DocumentCollaborationSync';
import { SessionDocumentReferences } from './SessionDocumentReferences';
import {
  OfficeComparisonTracking,
  comparisonOwnerKey,
  comparisonReviewPrompt,
  useOfficeReferenceSettings
} from './OfficeReferenceSettings';
import { useDocumentOperationMode } from '@keeco/shared/systemAppearance/documentOperationMode';

const pluginId = 'documents';

export function OfficeComposerIntegrationProvider({ children }: { children: ReactNode }) {
  return (
    <SessionComposerIntegrationProvider integration={OfficeComposerIntegration}>
      {children}
    </SessionComposerIntegrationProvider>
  );
}

function loadMaterialDraft(storage: ComposerStorage, owns: (draft: MaterialDraft) => boolean) {
  const saved = storage.read();
  if (!saved || (saved.pluginId && saved.pluginId !== pluginId)) return;
  const parsed = materialDraftSchema.safeParse(saved.value);
  if (parsed.success && owns(parsed.data)) return parsed.data;
}

function OfficeComposerIntegration({
  storage,
  operationScope,
  remote,
  external,
  revoked,
  submitting,
  input,
  children
}: ComposerIntegrationProps) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const userId = user?.id;
  const trackingOwner =
    status === 'authenticated' && !remote && !external && !revoked
      ? comparisonOwnerKey(user)
      : undefined;
  const {
    officeAgentRequest,
    clearOfficeAgentRequest,
    snapshotOfficeReviewAnnotations,
    rollbackOfficeReviewAnnotations,
    focusOfficeSelection,
    officeSelection,
    officePreviewOpen
  } = useOfficePreview();
  const documentSync = useDocumentCollaborationSync();
  const templateOwner = templateDraftOwner(user);
  const ownsDraft = useCallback(
    (draft: MaterialDraft) => draft.owner === (draft.templatePrompt ? templateOwner : userId),
    [templateOwner, userId]
  );
  const [storedDraft, setMaterialDraft] = useState(() => loadMaterialDraft(storage, ownsDraft));
  const [editMaterialDraft, setEditMaterialDraft] = useState(false);
  const changeMaterialDraft = useCallback(
    (draft?: MaterialDraft) => {
      if (!userId || (draft && !ownsDraft(draft))) return;
      setMaterialDraft(draft);
      storage.write(draft ? { pluginId, value: draft } : undefined);
    },
    [storage, userId, ownsDraft]
  );
  const officeQuote = usePendingOfficeQuote();
  useEffect(() => {
    if (officeQuote?.quote) input.current?.focus();
  }, [input, officeQuote?.quote]);
  const [explicitDocumentReferences, setDocumentReferences] = useState<SessionDocumentReference[]>(
    () => storage.readReferences()
  );
  const [documentDraftScope, setDocumentDraftScope] = useState(operationScope);
  const materialDraft =
    documentDraftScope === operationScope && storedDraft && ownsDraft(storedDraft)
      ? storedDraft
      : undefined;
  const [documentOperationMode] = useDocumentOperationMode(authSubjectId(user));
  const documentReferences = useMemo(
    () =>
      documentDraftScope === operationScope
        ? officeDraftReferences(explicitDocumentReferences, documentOperationMode)
        : [],
    [explicitDocumentReferences, documentOperationMode, documentDraftScope, operationScope]
  );
  useOfficeReferenceSettings({
    references: documentReferences,
    subjectId: authSubjectId(user),
    disabled: submitting,
    onFocus: focusOfficeSelection
  });
  useEffect(() => {
    if (documentDraftScope !== operationScope) {
      setDocumentDraftScope(operationScope);
      setMaterialDraft(loadMaterialDraft(storage, ownsDraft));
      setEditMaterialDraft(false);
      setDocumentReferences(storage.readReferences());
    } else {
      storage.writeReferences(explicitDocumentReferences);
    }
  }, [explicitDocumentReferences, ownsDraft, storage, operationScope, documentDraftScope]);
  const lastOfficeRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      documentDraftScope !== operationScope ||
      !officeAgentRequest ||
      lastOfficeRequest.current === officeAgentRequest.id
    )
      return;
    lastOfficeRequest.current = officeAgentRequest.id;
    const next = [...explicitDocumentReferences];
    for (const reference of officeAgentRequest.references) {
      const index = next.findIndex((entry) =>
        sameOfficeSelection(entry.selection, reference.selection)
      );
      if (index >= 0) next[index] = { ...next[index], ...reference };
      else next.push(reference);
    }
    const comparing = next.some((entry) => entry.comparisonRole);
    if (comparing && next.length > 16) {
      input.current?.notice(
        interfaceCopy('核对最多支持 16 处引用。请先移除不需要的引用，再添加。')
      );
      clearOfficeAgentRequest();
      return;
    }
    setDocumentReferences(
      comparing ? extendComparison(explicitDocumentReferences, next) : next.slice(-16)
    );
    if (officeAgentRequest.references.some((reference) => reference.annotations.length)) {
      if (!input.current?.text().trim()) {
        const text = comparing
          ? officeComparisonPrompt()
          : officeAgentRequest.references.every((reference) =>
                isPdfSourceRange(reference.selection)
              )
            ? '请结合批注分析选中内容。'
            : '请根据批注修改选中内容。';
        input.current?.replace(text);
      }
    }
    clearOfficeAgentRequest();
    input.current?.focus();
  }, [
    input,
    officeAgentRequest,
    clearOfficeAgentRequest,
    explicitDocumentReferences,
    documentDraftScope,
    operationScope
  ]);

  function replaceDraftPrompt(next?: MaterialDraft) {
    if (!materialDraft || !input.current) return;
    const text = input.current.text();
    const prompt = materialDraftPrompt(materialDraft);
    // The composer appends the prompt as a paragraph. Preserve edits and surrounding text.
    const start = `\n${text}\n`.lastIndexOf(`\n${prompt}\n`);
    if (start < 0) return;
    const before = text.slice(0, start);
    const after = text.slice(start + prompt.length);
    input.current.replace(
      next
        ? before + materialDraftPrompt(next) + after
        : before
          ? before.slice(0, -1) + after
          : after.slice(1)
    );
  }

  function editDraftSettings(next?: MaterialDraft) {
    replaceDraftPrompt(next);
    changeMaterialDraft(next);
  }

  function changeComparison(sourceId?: string) {
    input.current?.notice();
    setDocumentReferences((current) => setComparisonSource(current, sourceId));
    if (sourceId && !input.current?.text().trim()) input.current?.append(officeComparisonPrompt());
    if (
      !sourceId &&
      input.current &&
      [officeComparisonPrompt(), comparisonReviewPrompt()].includes(input.current.text())
    )
      input.current.replace('');
  }

  const binding: ComposerBinding = {
    pluginId,
    documentReferences,
    prefill(value) {
      const parsed = materialDraftSchema.safeParse(value);
      if (!parsed.success || !ownsDraft(parsed.data) || remote || revoked)
        return interfaceCopy('请重新选择资料和模板。');
      replaceDraftPrompt();
      changeMaterialDraft(parsed.data);
    },
    pluginDisabledReason: documentReferences.length
      ? '文档范围处理不能附加插件，请先移除选择。'
      : undefined,
    goalDisabledReason: documentReferences.length
      ? interfaceCopy('文档修改选区请先单独发送')
      : undefined,
    draft: materialDraft
      ? {
          value: materialDraft,
          prepare: (signal) => prepareMaterialDraft(materialDraft, signal),
          preparationError: interfaceCopy('未能准备起草文档，请重试。'),
          retryMessage: interfaceCopy(
            '已在「会话产物」建立《{{v0}}》。重新发送会继续使用这份文档。',
            { v0: materialDraft.title }
          ),
          validate({
            reviewedPlan,
            locked,
            agentId,
            nativeHistory,
            plugins,
            goalMode,
            command,
            steer,
            plan
          }) {
            if (
              reviewedPlan ||
              locked ||
              remote ||
              agentId ||
              external ||
              nativeHistory ||
              plugins ||
              documentReferences.length ||
              goalMode ||
              command ||
              steer ||
              plan
            )
              return interfaceCopy('请使用默认助手的执行模式起草，移除其他插件或编辑选区后发送。');
          }
        }
      : undefined,
    feedback: officeQuote
      ? {
          active: officeQuote.active,
          runId: officeQuote.quote.runId,
          placeholder: interfaceCopy('希望怎么修改？'),
          unavailable: interfaceCopy('无法追加到原任务，请移除引用后再发送。'),
          format: (text) =>
            [
              interfaceCopy('请修改《{{name}}》', { name: officeQuote.quote.name }),
              interfaceCopy('选中内容（仅供定位）{{quote}}', {
                quote: JSON.stringify({
                  documentId: officeQuote.quote.documentId,
                  ...(officeQuote.quote.targetCount > officeQuote.quote.targets.length
                    ? {
                        firstAndLast: officeQuote.quote.targets,
                        count: officeQuote.quote.targetCount
                      }
                    : { targets: officeQuote.quote.targets }),
                  version: officeQuote.quote.version,
                  text: officeQuote.quote.text
                })
              }),
              text
            ].join('\n'),
          render: (canSend) => (
            <div className="sess-reference-list">
              <span className="sess-reference-chip" title={officeQuote.quote.text}>
                <Quote size={13} aria-hidden />
                <span>
                  {officeQuote.quote.name} · {officeQuote.quote.text}
                </span>
                <ControlButton
                  htmlType="button"
                  disabled={submitting}
                  aria-label={interfaceCopy('移除引用')}
                  onClick={officeQuote.remove}
                >
                  <X size={12} aria-hidden />
                </ControlButton>
              </span>
              {!canSend && (
                <StatusNotice tone="warning" role="alert">
                  {interfaceCopy('无法追加到原任务，请移除引用后再发送。')}
                </StatusNotice>
              )}
            </div>
          )
        }
      : undefined,
    review: <OfficeConversationReview />,
    renderDraft: (draftPreparing) =>
      materialDraft &&
      !materialDraft.templatePrompt && (
        <div className="sess-reference-list" aria-label={interfaceCopy('起草文档')}>
          <span className="sess-reference-chip">
            {interfaceCopy('模板 · {{v0}}', { v0: materialDraft.template.name })}
          </span>
          {materialDraft.sources.map((source) => (
            <span className="sess-reference-chip" key={source.kind + source.id}>
              {interfaceCopy('参考 · {{v0}}', { v0: source.name })}
              <ControlButton
                htmlType="button"
                disabled={draftPreparing || submitting}
                aria-label={interfaceCopy('移除 {{v0}}', { v0: source.name })}
                onClick={() =>
                  changeMaterialDraft({
                    ...materialDraft,
                    sources: materialDraft.sources.filter((s) => s !== source)
                  })
                }
              >
                <X size={12} />
              </ControlButton>
            </span>
          ))}
          <span className="sess-reference-chip">
            {interfaceCopy('新建到 · 会话产物 / {{v0}}', { v0: materialDraft.title })}
          </span>
          <ControlButton
            htmlType="button"
            disabled={draftPreparing || submitting}
            onClick={() => setEditMaterialDraft(true)}
          >
            {interfaceCopy('修改起草设置')}
          </ControlButton>
          {editMaterialDraft && (
            <TemplateDraftDialog
              template={materialDraft.template}
              initialOwner={userId}
              initialDraft={materialDraft}
              initialFiles={materialDraft.sources.map((source) => ({
                kind: source.kind,
                id: source.id,
                name: source.name,
                mediaType: source.kind === 'attachment' ? source.mimeType : '',
                version: source.kind === 'document' ? source.reference.selection.version : null
              }))}
              onClose={() => setEditMaterialDraft(false)}
              onChange={editDraftSettings}
            />
          )}
          <ControlButton
            htmlType="button"
            disabled={draftPreparing || submitting}
            onClick={() => editDraftSettings()}
          >
            {interfaceCopy('取消起草')}
          </ControlButton>
        </div>
      ),
    renderControls: ({ nativeHistory, locked, canStage, agentId, useDefaultAgent }) => (
      <>
        {materialDraft?.templatePrompt && (
          <div className="agent-home-composer-context" aria-label={interfaceCopy('起草文档')}>
            <span
              className="agent-home-composer-mode agent-home-composer-capability"
              title={materialDraft.template.name}
            >
              <span className="agent-home-composer-mode-name">
                {interfaceCopy('模板 · {{v0}}', { v0: materialDraft.template.name })}
              </span>
              <ControlButton
                htmlType="button"
                type="text"
                size="small"
                className="agent-home-composer-mode-remove"
                icon={<X size={12} aria-hidden />}
                disabled={locked || submitting}
                aria-label={interfaceCopy('移除模板')}
                onClick={() => {
                  editDraftSettings();
                  input.current?.focus();
                }}
              />
            </span>
          </div>
        )}
        <SessionDocumentReferences
          references={documentReferences}
          disabled={submitting}
          activeSelection={officeSelection}
          onFocus={focusOfficeSelection}
          onCompare={changeComparison}
          onRemove={(reference) => {
            if (documentReferences.length === 1 && reference.comparisonRole) changeComparison();
            setDocumentReferences((current) =>
              current.filter((entry) => !sameOfficeSelection(entry.selection, reference.selection))
            );
          }}
        />
        {trackingOwner && !nativeHistory && (
          <OfficeComparisonTracking
            key={trackingOwner}
            ownerKey={trackingOwner}
            previewOpen={officePreviewOpen}
            references={documentReferences}
            disabled={submitting || locked || documentDraftScope !== operationScope}
            canStage={canStage && !documentReferences.length && !materialDraft}
            onFocus={focusOfficeSelection}
            onStage={(references) => {
              setDocumentReferences(references);
              input.current?.append(comparisonReviewPrompt());
            }}
          />
        )}
        {documentReferences.length && agentId ? (
          <ControlButton htmlType="button" onClick={useDefaultAgent}>
            {interfaceCopy('使用默认助手修改文档')}
          </ControlButton>
        ) : null}
      </>
    ),
    validate(agentId) {
      if (!validDocumentComparison(documentReferences))
        return interfaceCopy('请补齐基准和待核对文档，或退出核对。');
      if (documentReferences.length && (!documentSync.ready || agentId))
        return agentId
          ? interfaceCopy('文档选区修改请使用默认助手，移除当前智能体后重试。')
          : interfaceCopy('请先恢复文档修改记录。');
    },
    beforeSubmit: documentReferences.length
      ? async () => {
          snapshotOfficeReviewAnnotations(documentReferences);
          try {
            await documentSync.saveNow();
          } catch {
            rollbackOfficeReviewAnnotations(documentReferences);
            throw new Error(interfaceCopy('文档修改记录未保存，修改要求仍保留，请重试。'));
          }
        }
      : undefined,
    rollback() {
      if (!documentReferences.length) return;
      rollbackOfficeReviewAnnotations(documentReferences);
      void documentSync.saveNow().catch(() => {});
    },
    accepted(active) {
      if (materialDraft && loadMaterialDraft(storage, ownsDraft)?.key === materialDraft.key)
        storage.write();
      if (!active) return;
      if (materialDraft)
        setMaterialDraft((current) => (current?.key === materialDraft.key ? undefined : current));
      officeQuote?.remove();
      if (!documentReferences.length) return;
      setDocumentReferences((current) =>
        current.filter(
          (entry) =>
            !documentReferences.some((reference) =>
              sameOfficeSelection(entry.selection, reference.selection)
            )
        )
      );
      storage.writeReferences([]);
    },
    reset() {
      if (materialDraft) changeMaterialDraft();
      setDocumentReferences([]);
      storage.writeReferences([]);
    }
  };
  return children(binding);
}
