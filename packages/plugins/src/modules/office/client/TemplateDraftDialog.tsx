import { ContentState } from '@keeco/components/basic/ContentState';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Button, Checkbox, UnifiedSearchInput, Input, Modal } from '@keeco/components/basic';
import { apiQuery } from '@keeco/shared/api';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  makeMaterialDraft,
  materialDraftPrompt,
  selectDraftSources,
  type DraftTemplate,
  type MaterialDraft
} from './materialDraft';
import './TemplateDraftDialog.css';

export function TemplateDraftDialog({
  template,
  initialFiles,
  initialOwner,
  initialDraft,
  onChange,
  onClose
}: {
  template: DraftTemplate;
  initialFiles: FileEntry[];
  initialOwner?: string;
  initialDraft?: MaterialDraft;
  onChange?: (draft: MaterialDraft) => void;
  onClose: () => void;
}) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [title, setTitle] = useState(
    initialDraft?.title ?? copy('{{v0}}草稿', { v0: template.name })
  );
  const [selected, setSelected] = useState(initialOwner === user?.id ? initialFiles : []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef<AbortController | null>(null);
  useEffect(() => () => working.current?.abort(), []);
  const files = useInfiniteQuery({
    queryKey: ['office-draft-files', user?.tenantId, user?.id, query],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      apiQuery<{ data: FileEntry[]; hasMore: boolean }>('/api/v1/files', {
        query: { view: 'library', query, offset: pageParam },
        signal
      }),
    getNextPageParam: (last, _pages, offset) =>
      last.hasMore ? offset + last.data.length : undefined
  });
  const items =
    files.data?.pages
      .flatMap((page) => page.data)
      .filter((file) => file.kind !== 'folder' && !file.localOnly) ?? [];
  function toggle(file: FileEntry) {
    setError('');
    setSelected((current) =>
      current.some((item) => item.kind === file.kind && item.id === file.id)
        ? current.filter((item) => item.kind !== file.kind || item.id !== file.id)
        : [...current, file]
    );
  }
  async function handoff() {
    if (!user || working.current || !selected.length || selected.length > 15 || !title.trim())
      return;
    const controller = new AbortController();
    working.current = controller;
    setBusy(true);
    setError('');
    try {
      const sources = await selectDraftSources(selected, controller.signal);
      if (controller.signal.aborted) return;
      const materialDraft = makeMaterialDraft(template, title.trim(), sources, user.id);
      if (onChange) {
        onChange(
          initialDraft?.title === materialDraft.title
            ? { ...materialDraft, key: initialDraft.key }
            : materialDraft
        );
        onClose();
        return;
      }
      navigate('/session', {
        state: {
          pluginDraft: { pluginId: 'documents', value: materialDraft },
          launchPrompt: materialDraftPrompt(materialDraft)
        }
      });
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : copy('资料读取失败，请重试。'));
    } finally {
      working.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={copy('交给助手起草')}
      okText={copy(onChange ? '保存' : '前往会话')}
      cancelText={copy('取消')}
      confirmLoading={busy}
      okButtonProps={{ disabled: !title.trim() || !selected.length || selected.length > 15 }}
      onOk={() => void handoff()}
      onCancel={onClose}
    >
      <div className="office-draft-fields">
        <label>
          {copy('文档名称')}
          <Input
            autoFocus
            value={title}
            maxLength={255}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label>
          {copy('参考资料')}
          <UnifiedSearchInput
            aria-label={copy('搜索会话产物')}
            placeholder={copy('搜索会话产物')}
            value={query}
            maxLength={200}
            disabled={busy}
            onChange={setQuery}
          />
        </label>
        {selected.length ? (
          <div className="office-draft-selected">
            {selected.map((file) => (
              <Button
                key={file.kind + file.id}
                type="text"
                disabled={busy}
                aria-label={copy('移除 {{v0}}', { v0: file.name })}
                onClick={() => toggle(file)}
              >
                {file.name} ×
              </Button>
            ))}
          </div>
        ) : null}
        <div className="office-draft-files">
          {files.isPending && <ContentState busy title={copy('正在读取资料…')} />}
          {files.isError && <LoadFailure title={copy('资料读取失败')} onRetry={files.refetch} />}
          {files.isSuccess && !items.length && (
            <StatusNotice as="p" tone="neutral">
              {copy(query ? '没有匹配的资料' : '暂无资料')}
            </StatusNotice>
          )}
          {items.map((file) => {
            const checked = selected.some((item) => item.id === file.id && item.kind === file.kind);
            return (
              <Checkbox
                key={file.kind + file.id}
                checked={checked}
                disabled={busy || (!checked && selected.length >= 15)}
                onChange={() => toggle(file)}
              >
                {file.name}
              </Checkbox>
            );
          })}
          {files.hasNextPage && (
            <Button
              type="text"
              loading={files.isFetchingNextPage}
              onClick={() => void files.fetchNextPage()}
            >
              {copy('加载更多')}
            </Button>
          )}
        </div>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}
