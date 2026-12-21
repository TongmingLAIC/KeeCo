import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import './KnowledgeHubPage.css';
import book from '@keeco/shared/assets/mobile/knowledge/book.svg';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { MobileActionBar } from '@keeco/components/mobile/MobileActionBar';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { PrimaryActionButton } from '@keeco/components/basic/Controls';
import {
  App as AntdApp,
  Button,
  FilePicker,
  Input,
  InputNumber,
  Skeleton,
  Tabs,
  Tag
} from '@keeco/components/basic';
import { Pencil, Search, Trash2, Upload } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  KnowledgeBase,
  KnowledgeDocument,
  KnowledgeRetrievalResult,
  KnowledgeScope
} from '@keeco/shared/api/types/knowledge';
import { knowledgeBaseCanRetrieve } from '@keeco/plugins/knowledge/client/api/knowledge';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  useDeleteKnowledgeBase,
  useDeleteKnowledgeDocument,
  useKnowledgeDocuments,
  useKnowledgeWorkflowUsage,
  useRefreshKnowledgeDocument,
  useRetrieveKnowledge,
  useUpdateKnowledgeBase,
  useUploadKnowledgeDocument
} from '@keeco/plugins/knowledge/client/hooks';
import { ContentState, CopyableText, QueryState } from '@keeco/components/basic';
import { marketWorkflowEditorHref } from '@keeco/shared/menu/marketRoutes';
import { KnowledgeChunksDrawer } from './KnowledgeChunksDrawer';
import { KnowledgeBaseFormModal, type KnowledgeBaseFormValues } from './KnowledgeBaseFormModal';
import {
  allowedDocumentMimeTypes,
  baseStatusLabels,
  baseStatusTagColors,
  documentStatusLabels,
  documentTypeLabel,
  formatBytes,
  knowledgeKindLabel,
  maximumUploadBytes,
  visibilityLabels,
  workflowUsageSourceLabels
} from './knowledgePresentation';

function engineTypeLabel(engineType: string): string {
  if (!engineType) return '未配置';
  return engineType === 'ragflow' ? 'RAGFlow' : engineType;
}

function retrievalSourceTitle(result: KnowledgeRetrievalResult): string {
  const title = result.metadata?.title;
  if (typeof title === 'string' && title.trim()) return title;
  return result.sourceRef || '未标注来源';
}

function retrievalScorePercent(score: number): number {
  const percent = score <= 1 ? score * 100 : score;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

function DocumentsTab({
  scope,
  base,
  canManage,
  mobileUpload = false,
  documentId
}: {
  scope: KnowledgeScope;
  base: KnowledgeBase;
  canManage: boolean;
  mobileUpload?: boolean;
  documentId?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message, modal } = AntdApp.useApp();
  const upload = useUploadKnowledgeDocument(scope);
  const remove = useDeleteKnowledgeDocument(scope);
  const refresh = useRefreshKnowledgeDocument(scope);
  const uploadPicker = useRef<HTMLInputElement>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [uploadCount, setUploadCount] = useState(0);
  const [chunksDoc, setChunksDoc] = useState<KnowledgeDocument | null>(null);
  const openedSearchDocument = useRef<string | undefined>(undefined);

  const documentsQuery = useKnowledgeDocuments(scope, base.id);
  const documents = documentsQuery.error ? undefined : documentsQuery.data;
  const mobile = useMobileForm();
  useEffect(() => {
    if (!documentId || openedSearchDocument.current === documentId) return;
    const document = documents?.find((item) => item.id === documentId);
    if (!document) return;
    openedSearchDocument.current = documentId;
    setChunksDoc(document);
  }, [documentId, documents]);

  const hasParsing = useMemo(
    () => (documents ?? []).some((doc) => doc.status === 'parsing' || doc.status === 'uploaded'),
    [documents]
  );

  // Documents stuck on "parsing" are re-synced from the retrieval engine on an
  // interval. The refresh endpoint persists the engine's real status (indexed /
  // failed) back onto the platform record and the hook patches it into the list
  // cache, so the interval stops once parsing finishes.
  const documentsRef = useRef(documents ?? []);
  documentsRef.current = documents ?? [];
  const refreshRef = useRef(refresh.mutate);
  refreshRef.current = refresh.mutate;

  useEffect(() => {
    if (!hasParsing || !canManage) return undefined;
    const tick = () => {
      for (const doc of documentsRef.current) {
        if (doc.status === 'parsing' || doc.status === 'uploaded')
          refreshRef.current({ id: doc.id });
      }
    };
    tick();
    const timer = window.setInterval(tick, 3000);
    return () => window.clearInterval(timer);
  }, [hasParsing, canManage]);

  async function doUpload(file: File) {
    setUploadCount((count) => count + 1);
    try {
      await upload.mutateAsync({ knowledgeBaseId: base.id, file });
      message.success(interfaceCopy('已上传「{{v0}}」，处理完成后即可搜索', { v0: file.name }));
    } catch (error) {
      message.error(error instanceof Error ? error.message : interfaceCopy('上传失败'));
    } finally {
      setUploadCount((count) => count - 1);
    }
  }

  function uploadFiles(files: FileList | null) {
    for (const file of Array.from(files ?? [])) {
      if (file.size > maximumUploadBytes) {
        message.error(interfaceCopy('「{{v0}}」超过 30MB 上限', { v0: file.name }));
      } else if (
        !allowedDocumentMimeTypes.includes(file.type.split(';', 1)[0]!.trim().toLowerCase())
      ) {
        message.error(interfaceCopy('「{{v0}}」的文件类型不受支持', { v0: file.name }));
      } else {
        void doUpload(file);
      }
    }
  }

  function deleteDocument(document: KnowledgeDocument) {
    modal.confirm({
      title: interfaceCopy('删除文档'),
      content: interfaceCopy('「{{v0}}」及其内容将从知识库中删除。', { v0: document.name }),
      okText: interfaceCopy('删除'),
      cancelText: interfaceCopy('取消'),
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await remove.mutateAsync({ id: document.id, knowledgeBaseId: base.id });
          message.success(interfaceCopy('文档已删除'));
        } catch (error) {
          message.error(error instanceof Error ? error.message : interfaceCopy('删除失败'));
        }
      }
    });
  }
  const items = (documents ?? []).map((document) => {
    const status = documentStatusLabels[document.status];
    const detail =
      document.status === 'parsing'
        ? `${document.parseProgress}%`
        : document.status === 'failed'
          ? document.error
          : undefined;
    return {
      id: document.id,
      name: document.name,
      mediaType: document.mimeType,
      type: documentTypeLabel(document.mimeType),
      secondaryText: [documentTypeLabel(document.mimeType), status, detail]
        .filter(Boolean)
        .join(' · '),
      modified: formatFullDateTime(document.updatedAt),
      size: formatBytes(document.sizeBytes),
      document,
      cells: {
        status: (
          <span className="knowledge-document-status" data-status={document.status} title={detail}>
            {detail ? `${status} · ${detail}` : status}
          </span>
        )
      }
    };
  });

  const uploadButton = canManage && !documentsQuery.error && (
    <PrimaryActionButton
      mobileAction={mobile && mobileUpload ? 'primary' : undefined}
      block={mobile && mobileUpload}
      icon={<Upload size={16} />}
      loading={uploadCount > 0}
      onClick={() => uploadPicker.current?.click()}
    >
      {interfaceCopy('上传文件')}
    </PrimaryActionButton>
  );
  return (
    <div
      className="knowledge-documents"
      onDragOver={(event) => {
        if (!canManage || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDraggingFiles(true);
      }}
      onDragLeave={(event) => {
        if (!(
          event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
        ))
          setDraggingFiles(false);
      }}
      onDrop={(event) => {
        if (!canManage || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDraggingFiles(false);
        uploadFiles(event.dataTransfer.files);
      }}
    >
      {canManage && (
        <FilePicker
          hidden
          ref={uploadPicker}
          multiple
          accept={allowedDocumentMimeTypes.join(',')}
          onChange={(event) => {
            uploadFiles(event.currentTarget.files);
            event.currentTarget.value = '';
          }}
        />
      )}
      <DocumentBrowser
        label={base.name}
        root={{ name: interfaceCopy('文档') }}
        items={items}
        columns={['modified', 'type', 'size', 'status']}
        columnLabels={{ status: interfaceCopy('状态') }}
        onOpen={({ document }) => setChunksDoc(document)}
        onPreview={({ document }) => setChunksDoc(document)}
        onRefresh={documentsQuery.refetch}
        loading={documentsQuery.isLoading}
        error={documentsQuery.error?.message}
        showItemCount={false}
        emptyContent={
          <ContentState
            layout="fill"
            title={interfaceCopy('暂无文档')}
            description={
              canManage &&
              interfaceCopy(
                '支持 TXT、Markdown、HTML、PDF、Word、Excel、PPT、JSON，单个文件不超过 30MB'
              )
            }
          />
        }
        primaryAction={!mobile && uploadButton}
        onCommand={(command, item) => {
          if (command !== 'delete' || !item || !canManage) return false;
          deleteDocument(item.document);
          return true;
        }}
        itemMenu={(item) =>
          item && canManage
            ? [
                {
                  key: 'delete',
                  label: interfaceCopy('删除文档'),
                  icon: <Trash2 size={16} />,
                  danger: true,
                  onClick: () => deleteDocument(item.document)
                }
              ]
            : []
        }
      />
      {canManage && draggingFiles && (
        <div className="knowledge-document-drop" role="status">
          <Upload size={20} aria-hidden />
          {interfaceCopy('松开以上传文件')}
        </div>
      )}
      {mobile && mobileUpload && uploadButton && (
        <MobileActionBar className="mobile-knowledge-bar" primary={uploadButton} />
      )}
      {chunksDoc && !documentsQuery.error ? (
        <KnowledgeChunksDrawer
          scope={scope}
          knowledgeBaseId={base.id}
          document={(documents ?? []).find((doc) => doc.id === chunksDoc.id) ?? chunksDoc}
          canManage={canManage}
          onClose={() => setChunksDoc(null)}
        />
      ) : null}
    </div>
  );
}

function RetrievalTestTab({
  scope,
  base,
  mobile
}: {
  scope: KnowledgeScope;
  base: KnowledgeBase;
  mobile: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = AntdApp.useApp();
  const [query, setQuery] = useState('');
  const [topK, setTopK] = useState(5);
  const retrieve = useRetrieveKnowledge(scope);
  const canRetrieve = knowledgeBaseCanRetrieve(base);
  const [source, setSource] = useState('');
  const documents = useKnowledgeDocuments(scope, base.id, {
    enabled: mobile && !!retrieve.data?.length && canRetrieve
  });
  const sourceDocument = (ref: string) =>
    mobile && !documents.error && canRetrieve
      ? documents.data?.find(
          (document) =>
            document.knowledgeBaseId === base.id &&
            document.status === 'indexed' &&
            !!document.engineDocumentId &&
            ref === 'knowledge:' + base.id + '/document:' + document.engineDocumentId
        )
      : undefined;
  const selected = sourceDocument(source);

  function runRetrieve() {
    const nextQuery = query.trim();
    if (!nextQuery || !canRetrieve) return;
    retrieve.mutate(
      { knowledgeBaseId: base.id, query: nextQuery, topK },
      { onError: (error) => message.error(error.message) }
    );
  }

  return (
    <div className="knowledge-panel">
      {!canRetrieve ? (
        <ContentState
          title={base.enabled ? interfaceCopy('知识库尚未准备好') : interfaceCopy('知识库已停用')}
          description={
            base.enabled ? '请先上传文档，等待处理完成后再搜索。' : '启用后即可搜索其中的内容。'
          }
        />
      ) : (
        <>
          <form
            className="knowledge-retrieval-composer"
            onSubmit={(event) => {
              event.preventDefault();
              runRetrieve();
            }}
          >
            <Input
              size="large"
              placeholder={interfaceCopy('例如：退货需要哪些材料？')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              allowClear
              prefix={<Search size={16} />}
              aria-label={interfaceCopy('搜索问题')}
            />
            <div className="knowledge-retrieval-controls">
              <label className="knowledge-retrieval-topk">
                <span>{interfaceCopy('结果数量')}</span>
                <InputNumber
                  min={1}
                  max={20}
                  value={topK}
                  onChange={(value) => setTopK(value ?? 5)}
                  aria-label={interfaceCopy('结果数量')}
                />
              </label>
              <Button
                type="primary"
                htmlType="submit"
                loading={retrieve.isPending}
                disabled={!query.trim()}
              >
                {interfaceCopy('搜索')}
              </Button>
            </div>
          </form>

          {retrieve.isPending ? (
            <div className="knowledge-retrieval-pending" aria-busy="true">
              <Skeleton active title={{ width: '30%' }} paragraph={{ rows: 3 }} />
            </div>
          ) : retrieve.data ? (
            retrieve.data.length === 0 ? (
              <ContentState
                title={interfaceCopy('没有找到相关内容')}
                description={interfaceCopy('换个问法，或确认文档已经完成解析后再试。')}
              />
            ) : (
              <section className="knowledge-retrieval-results" aria-live="polite">
                <header className="knowledge-retrieval-results-head">
                  <h2>
                    {interfaceCopy('召回 ')}
                    {retrieve.data.length}
                    {interfaceCopy(' 条')}
                  </h2>
                  <span>{interfaceCopy('按相似度从高到低排列')}</span>
                </header>
                <ol className="knowledge-retrieval-list">
                  {retrieve.data.map((result, index) => {
                    const percent = retrievalScorePercent(result.score);
                    return (
                      <li key={`${result.sourceRef}-${index}`} className="knowledge-retrieval-item">
                        <div className="knowledge-retrieval-item-header">
                          <span className="knowledge-retrieval-rank">{index + 1}</span>
                          <div
                            className="knowledge-retrieval-score"
                            title={interfaceCopy('相似度 {{v0}}%', { v0: percent })}
                          >
                            <span className="knowledge-retrieval-score-track" aria-hidden="true">
                              <span
                                className="knowledge-retrieval-score-fill"
                                style={{ width: `${percent}%` }}
                              />
                            </span>
                            <strong>{percent}%</strong>
                          </div>
                          <span
                            className="knowledge-retrieval-source"
                            title={retrievalSourceTitle(result)}
                          >
                            {retrievalSourceTitle(result)}
                          </span>
                        </div>
                        <p className="knowledge-retrieval-snippet">{result.text}</p>
                        {sourceDocument(result.sourceRef) && (
                          <Button onClick={() => setSource(result.sourceRef)}>
                            {interfaceCopy('查看片段')}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </section>
            )
          ) : (
            <ContentState title={interfaceCopy('输入问题，查找知识库中的内容')} />
          )}
        </>
      )}
      {selected && (
        <KnowledgeChunksDrawer
          scope={scope}
          knowledgeBaseId={base.id}
          document={selected}
          canManage={false}
          onClose={() => setSource('')}
        />
      )}
    </div>
  );
}

function SettingsField({ label, children }: { label: string; children: ReactNode }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="knowledge-settings-field">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function SettingsTab({
  base,
  canManage,
  onEdit,
  onDelete
}: {
  base: KnowledgeBase;
  canManage: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const description = base.description?.trim();

  return (
    <div className="knowledge-panel knowledge-settings">
      <section className="knowledge-settings-card">
        <header className="knowledge-settings-card-head">
          <div>
            <h2>{interfaceCopy('基本信息')}</h2>
          </div>
          {canManage ? (
            <Button variant="outlined" icon={<Pencil size={14} />} onClick={onEdit}>
              {interfaceCopy('编辑')}
            </Button>
          ) : null}
        </header>
        <dl className="knowledge-settings-fields">
          <SettingsField label={interfaceCopy('名称')}>{base.name}</SettingsField>
          <SettingsField label={interfaceCopy('描述')}>
            {description ? (
              description
            ) : (
              <span className="knowledge-settings-muted">{interfaceCopy('暂无描述')}</span>
            )}
          </SettingsField>
          <SettingsField label={interfaceCopy('可见范围')}>
            {visibilityLabels[base.visibility] ?? base.visibility}
          </SettingsField>
          <SettingsField label={interfaceCopy('状态')}>
            <Tag variant="filled" color={base.enabled ? 'green' : 'default'}>
              {base.enabled ? interfaceCopy('启用') : interfaceCopy('已停用')}
            </Tag>
          </SettingsField>
          <SettingsField label={interfaceCopy('创建时间')}>
            {formatFullDateTime(base.createdAt)}
          </SettingsField>
          <SettingsField label={interfaceCopy('更新时间')}>
            {formatFullDateTime(base.updatedAt)}
          </SettingsField>
        </dl>
      </section>

      <Disclosure className="knowledge-settings-advanced">
        <Disclosure.Summary>{interfaceCopy('高级信息')}</Disclosure.Summary>
        <section className="knowledge-settings-card">
          <header className="knowledge-settings-card-head">
            <div>
              <h2>{interfaceCopy('检索引擎')}</h2>
            </div>
            <Tag variant="filled" color={baseStatusTagColors[base.status] ?? 'default'}>
              {baseStatusLabels[base.status] ?? base.status}
            </Tag>
          </header>
          <dl className="knowledge-settings-fields">
            <SettingsField label="ID">
              <CopyableText value={base.id} />
            </SettingsField>
            <SettingsField label={interfaceCopy('类型')}>
              {knowledgeKindLabel(base.kind)}
            </SettingsField>
            <SettingsField label={interfaceCopy('引擎类型')}>
              {engineTypeLabel(base.engineType)}
            </SettingsField>
            <SettingsField label={interfaceCopy('数据集 ID')}>
              {base.engineDatasetId ? (
                <CopyableText value={base.engineDatasetId} />
              ) : (
                <span className="knowledge-settings-muted">{interfaceCopy('未绑定')}</span>
              )}
            </SettingsField>
          </dl>
          {Object.keys(base.engineConfig ?? {}).length > 0 && (
            <Disclosure className="knowledge-settings-config">
              <Disclosure.Summary className="knowledge-settings-config-label">
                {interfaceCopy('引擎配置')}
              </Disclosure.Summary>
              <pre className="knowledge-config-json">
                {JSON.stringify(base.engineConfig, null, 2)}
              </pre>
            </Disclosure>
          )}
        </section>
      </Disclosure>

      {canManage ? (
        <section className="knowledge-settings-card knowledge-settings-danger-card">
          <header className="knowledge-settings-card-head">
            <div>
              <h2>{interfaceCopy('删除知识库')}</h2>
              <StatusNotice as="p" tone="warning">
                {interfaceCopy('删除「')}
                {base.name}
                {interfaceCopy('」及其中的文档将被永久删除，相关工作流将无法再使用它。')}
              </StatusNotice>
            </div>
            <Button variant="outlined" danger icon={<Trash2 size={14} />} onClick={onDelete}>
              {interfaceCopy('删除知识库')}
            </Button>
          </header>
        </section>
      ) : null}
    </div>
  );
}

function WorkflowUsageTab({ scope, base }: { scope: KnowledgeScope; base: KnowledgeBase }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const usageQuery = useKnowledgeWorkflowUsage(scope, base.id);

  return (
    <QueryState
      isLoading={usageQuery.isLoading}
      error={usageQuery.error}
      data={usageQuery.data ?? []}
      isEmpty={(data) => data.length === 0}
      onRetry={() => usageQuery.refetch()}
      emptyDescription="暂无工作流使用这个知识库。"
    >
      {(data) => (
        <div className="knowledge-workflow-list">
          {data.map((usage) => (
            <div key={usage.workflowId} className="knowledge-workflow-item">
              <div className="knowledge-workflow-item-header">
                <strong>{usage.name}</strong>
                <Tag variant="filled">
                  {workflowUsageSourceLabels[usage.source] ?? usage.source}
                </Tag>
              </div>
              <div className="knowledge-workflow-meta">
                <span>v{usage.version}</span>
                <Link
                  className="knowledge-workflow-link"
                  to={marketWorkflowEditorHref(usage.workflowId)}
                >
                  {interfaceCopy('打开编排')}
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
    </QueryState>
  );
}

export function KnowledgeBaseDetail({
  scope,
  base,
  canManage,
  documentId,
  browseOnly = false,
  backLabel = interfaceCopy('返回知识库'),
  onBack
}: {
  scope: KnowledgeScope;
  base: KnowledgeBase;
  canManage: boolean;
  documentId?: string;
  browseOnly?: boolean;
  backLabel?: string;
  onBack: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message, modal } = AntdApp.useApp();
  const nonReadyStatus = base.status === 'provisioning' || base.status === 'failed';
  const mobile = useMobileForm() && !browseOnly;
  const [tab, setTab] = useState('documents');
  const [editOpen, setEditOpen] = useState(false);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const update = useUpdateKnowledgeBase(scope);
  const removeBase = useDeleteKnowledgeBase(scope);

  async function submitEdit(values: KnowledgeBaseFormValues) {
    setEditSubmitting(true);
    try {
      await update.mutateAsync({
        id: base.id,
        name: values.name,
        description: values.description,
        enabled: values.enabled
      });
      message.success('知识库已更新');
      setEditOpen(false);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setEditSubmitting(false);
    }
  }

  function confirmDelete() {
    modal.confirm({
      title: interfaceCopy('删除知识库'),
      content: `「${base.name}」及其中的文档将被永久删除，相关工作流将无法再使用它。此操作无法撤销。`,
      okText: interfaceCopy('删除'),
      okButtonProps: { danger: true },
      cancelText: interfaceCopy('取消'),
      onOk: async () => {
        try {
          await removeBase.mutateAsync({ id: base.id });
          message.success('知识库已删除');
          onBack();
        } catch (error) {
          message.error(error instanceof Error ? error.message : '删除失败');
        }
      }
    });
  }

  return (
    <div className="knowledge-detail">
      <MaterialDetailHeader
        backLabel={backLabel}
        onBack={onBack}
        icon={<spectrumIcons.knowledge size={48} />}
        title={
          mobile ? interfaceCopy(tab === 'retrieval' ? '搜索知识库' : '知识库文档') : base.name
        }
        meta={
          !mobile &&
          (base.description || !base.enabled || nonReadyStatus) && (
            <>
              {base.description && (
                <p className="knowledge-detail-description">{base.description}</p>
              )}
              {!base.enabled && <Tag variant="filled">{interfaceCopy('已停用')}</Tag>}
              {nonReadyStatus && (
                // A base can be enabled yet still provisioning or failed; the
                // header must not present it as healthy by leaving the status
                // only in the settings tab.
                <Tag variant="filled" color={baseStatusTagColors[base.status] ?? 'default'}>
                  {baseStatusLabels[base.status] ?? base.status}
                </Tag>
              )}
            </>
          )
        }
      />

      {mobile && (
        <div className="mobile-knowledge-book">
          <img src={book} alt="" />
          <strong>{base.name}</strong>
          {!base.enabled && <Tag variant="filled">{interfaceCopy('已停用')}</Tag>}
          {nonReadyStatus && (
            <Tag variant="filled" color={baseStatusTagColors[base.status] ?? 'default'}>
              {baseStatusLabels[base.status] ?? base.status}
            </Tag>
          )}
          {base.description && (
            // The desktop header shows base.description; the mobile book cover
            // must not drop what the knowledge base is for.
            <p className="mobile-knowledge-book-description">{base.description}</p>
          )}
        </div>
      )}
      {browseOnly ? (
        <DocumentsTab scope={scope} base={base} canManage={false} documentId={documentId} />
      ) : (
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: 'documents',
              label: mobile
                ? interfaceCopy('文档')
                : interfaceCopy('文档（{{v0}}）', { v0: base.itemCount }),
              children: (
                <DocumentsTab
                  scope={scope}
                  base={base}
                  canManage={canManage}
                  documentId={documentId}
                  mobileUpload={tab === 'documents'}
                />
              )
            },
            {
              key: 'retrieval',
              label: interfaceCopy(mobile ? '搜索' : '搜索知识库'),
              children: (
                <RetrievalTestTab
                  scope={scope}
                  base={base}
                  mobile={mobile && tab === 'retrieval'}
                />
              )
            },
            {
              key: 'settings',
              label: interfaceCopy('设置'),
              children: (
                <SettingsTab
                  base={base}
                  canManage={canManage}
                  onEdit={() => setEditOpen(true)}
                  onDelete={confirmDelete}
                />
              )
            },
            {
              key: 'workflows',
              label: interfaceCopy(mobile ? '工作流' : '相关工作流'),
              children: <WorkflowUsageTab scope={scope} base={base} />
            }
          ]}
        />
      )}

      <KnowledgeBaseFormModal
        open={editOpen && canManage}
        editing={base}
        submitting={editSubmitting}
        onClose={() => setEditOpen(false)}
        onSubmit={(values) => void submitEdit(values)}
      />
    </div>
  );
}
