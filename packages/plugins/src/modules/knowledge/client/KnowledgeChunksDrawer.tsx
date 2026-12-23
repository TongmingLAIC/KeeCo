import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  App as AntdApp,
  Button,
  Drawer,
  Empty,
  Input,
  ConfirmActionButton,
  Modal,
  QueryState,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { Plus } from 'lucide-react';
import { useId, useState } from 'react';
import type {
  KnowledgeChunk,
  KnowledgeDocument,
  KnowledgeScope
} from '@keeco/shared/api/types/knowledge';
import {
  useAddKnowledgeChunk,
  useDeleteKnowledgeChunk,
  useKnowledgeChunks,
  useUpdateKnowledgeChunk
} from '@keeco/plugins/knowledge/client/hooks';
import { documentTypeLabel, documentStatusLabels, formatBytes } from './knowledgePresentation';
import { formatFullDateTime } from '@keeco/shared/domain';

/**
 * Chunk editor for one document. Chunks live in the retrieval engine; this
 * panel lists them and supports add/edit/delete through the engine proxy.
 */
export function KnowledgeChunksDrawer({
  scope,
  knowledgeBaseId,
  document,
  canManage,
  onClose
}: {
  scope: KnowledgeScope;
  knowledgeBaseId: string;
  document: KnowledgeDocument;
  canManage: boolean;
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = AntdApp.useApp();

  const [editing, setEditing] = useState<KnowledgeChunk | 'new' | null>(null);
  const [draft, setDraft] = useState('');
  const editorId = useId();

  const chunksQuery = useKnowledgeChunks(scope, knowledgeBaseId, document.id, {
    enabled: true,
    retry: false
  });
  const addChunk = useAddKnowledgeChunk(scope);
  const updateChunk = useUpdateKnowledgeChunk(scope);
  const deleteChunk = useDeleteKnowledgeChunk(scope);

  const editable = canManage && document.status === 'indexed';

  function openEdit(chunk: KnowledgeChunk | 'new') {
    setEditing(chunk);
    setDraft(chunk === 'new' ? '' : chunk.content);
  }

  async function submitDraft() {
    const content = draft.trim();
    if (!content) {
      message.warning('请输入内容');
      return;
    }
    try {
      if (editing === 'new') {
        await addChunk.mutateAsync({ knowledgeBaseId, documentId: document.id, content });
        message.success('内容已添加');
      } else if (editing) {
        await updateChunk.mutateAsync({
          knowledgeBaseId,
          documentId: document.id,
          chunkId: editing.id,
          content
        });
        message.success('内容已更新');
      }
      setEditing(null);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败');
    }
  }

  async function confirmDelete(chunk: KnowledgeChunk) {
    await deleteChunk.mutateAsync({
      knowledgeBaseId,
      documentId: document.id,
      chunkId: chunk.id
    });
    message.success('内容已删除');
  }

  return (
    <Drawer
      title={
        <Space wrap>
          <span>{document.name}</span>
          <Tag variant="filled">{documentTypeLabel(document.mimeType)}</Tag>
          {/* The document list renders sizeBytes as its "size" column; the drawer
              must keep the file size instead of dropping it once a document is opened. */}
          <span>{formatBytes(document.sizeBytes)}</span>
          <time className="knowledge-document-created" dateTime={document.createdAt}>
            {interfaceCopy('创建于 {{time}}', { time: formatFullDateTime(document.createdAt) })}
          </time>
          <time className="knowledge-document-updated" dateTime={document.updatedAt}>
            {interfaceCopy('更新于 {{time}}', { time: formatFullDateTime(document.updatedAt) })}
          </time>
        </Space>
      }
      overlaySize="standard"
      open
      onClose={onClose}
      destroyOnHidden
      extra={
        editable ? (
          <Button variant="outlined" icon={<Plus size={14} />} onClick={() => openEdit('new')}>
            {interfaceCopy('添加内容')}
          </Button>
        ) : null
      }
    >
      {document.status !== 'indexed' ? (
        <Typography.Paragraph type="secondary">
          {interfaceCopy('文档完成解析并索引后，才能查看和编辑内容。当前状态：')}
          {document.status === 'parsing'
            ? interfaceCopy('解析中（{{v0}}%）', { v0: document.parseProgress })
            : document.status === 'failed' && document.error
              ? // The document list's status cell shows `status · error`; the
                // drawer must keep the failure reason too.
                `${documentStatusLabels[document.status]} · ${document.error}`
              : documentStatusLabels[document.status]}
        </Typography.Paragraph>
      ) : null}
      <QueryState
        isLoading={chunksQuery.isLoading}
        error={chunksQuery.error}
        data={chunksQuery.data}
        isEmpty={(data) => data.length === 0}
        onRetry={() => chunksQuery.refetch()}
        empty={<Empty description={interfaceCopy('暂无可查看的内容。')} />}
      >
        {(data) => (
          <ul className="knowledge-content-list">
            {data.map((chunk, index) => (
              <li key={chunk.id}>
                <p className="knowledge-content-text">{chunk.content}</p>
                {editable && (
                  <div className="knowledge-content-actions">
                    <Button type="text" onClick={() => openEdit(chunk)}>
                      {interfaceCopy('编辑')}
                    </Button>
                    <ConfirmActionButton
                      type="text"
                      confirmTitle={interfaceCopy('删除第 {{v0}} 段？', { v0: index + 1 })}
                      confirmContent={
                        <>
                          <p>{document.name}</p>
                          {interfaceCopy('删除后将无法在知识库中检索此片段。')}
                        </>
                      }
                      confirmLabel={interfaceCopy('删除')}
                      describeError={(error) =>
                        error instanceof Error ? error.message : interfaceCopy('删除失败')
                      }
                      onConfirm={() => confirmDelete(chunk)}
                    >
                      {interfaceCopy('删除')}
                    </ConfirmActionButton>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </QueryState>

      <Modal
        overlaySize="prompt"
        title={editing === 'new' ? interfaceCopy('添加文档片段') : interfaceCopy('编辑文档片段')}
        open={editing !== null}
        onCancel={() => setEditing(null)}
        onOk={() => void submitDraft()}
        confirmLoading={addChunk.isPending || updateChunk.isPending}
        okText={editing === 'new' ? interfaceCopy('添加') : interfaceCopy('保存')}
        cancelText={interfaceCopy('取消')}
        destroyOnHidden
      >
        <Typography.Paragraph type="secondary">{document.name}</Typography.Paragraph>
        <label className="knowledge-content-editor" htmlFor={editorId}>
          {interfaceCopy('内容')}
          <Input.TextArea
            id={editorId}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={10}
            maxLength={65536}
            showCount
            placeholder={interfaceCopy('内容')}
          />
        </label>
      </Modal>
    </Drawer>
  );
}
