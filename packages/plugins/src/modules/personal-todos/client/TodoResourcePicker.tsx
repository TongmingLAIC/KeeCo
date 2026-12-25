import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState } from 'react';
import type { TodoDetails } from '@keeco/contracts';
import { Button, UnifiedSearchInput, Modal, Tabs } from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api';
type Result = { id: string; kind: string; title: string; href: string };
export function TodoResourcePicker({
  onClose,
  onSelect
}: {
  onClose: () => void;
  onSelect: (link: TodoDetails['links'][number]) => void;
}) {
  const [category, setCategory] = useState('sessions'),
    [query, setQuery] = useState(''),
    [offset, setOffset] = useState(0),
    [result, setResult] = useState<{ items: Result[]; hasMore: boolean; unavailable: string[] }>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    const timer = setTimeout(
      () =>
        void apiCommand<{ items: Result[]; hasMore: boolean; unavailable: string[] }>(
          '/api/v1/search/query',
          { query, category, offset, language: 'zh' },
          { signal: controller.signal }
        )
          .then((next) => {
            if (!controller.signal.aborted)
              setResult((old) =>
                offset ? { ...next, items: [...(old?.items ?? []), ...next.items] } : next
              );
          })
          .catch((e) => {
            if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '读取失败。');
          })
          .finally(() => {
            if (!controller.signal.aborted) setBusy(false);
          }),
      200
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [category, query, offset, retry]);
  return (
    <Modal open title="关联资料" overlaySize="standard" footer={null} onCancel={onClose}>
      <div className="keeco-todo-form">
        <Tabs
          activeKey={category}
          onChange={(value) => {
            setCategory(value);
            setOffset(0);
            setResult(undefined);
          }}
          items={[
            { key: 'sessions', label: '会话与会议' },
            { key: 'files', label: '文档与文件' }
          ]}
        />
        <UnifiedSearchInput
          autoFocus
          aria-label="搜索关联资料"
          placeholder="搜索名称或正文"
          maxLength={120}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setOffset(0);
          }}
        />
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
            <Button onClick={() => setRetry((n) => n + 1)}>重试</Button>
          </StatusNotice>
        )}
        {busy && <ContentState busy title={'正在读取…'} />}
        {!!result?.unavailable.length && (
          <StatusNotice as="p" tone="warning" role="status">
            部分资料不可访问。
          </StatusNotice>
        )}
        {result?.items.map((item) => {
          const kind =
            category === 'sessions'
              ? 'session'
              : new URL(item.href, 'https://keeco.invalid').searchParams.get('fileKind');
          return kind === 'session' || kind === 'document' || kind === 'attachment' ? (
            <Button
              key={item.kind + item.id}
              onClick={() =>
                onSelect({
                  kind,
                  target: item.id,
                  label: item.title,
                  ...(kind === 'attachment' ? { attachmentSource: 'catalog' } : {})
                })
              }
            >
              {item.title}
            </Button>
          ) : null;
        })}
        {!busy && !error && result && !result.items.length && <p>没有匹配的资料</p>}
        {result?.hasMore && (
          <Button disabled={busy} onClick={() => setOffset((n) => n + 20)}>
            加载更多
          </Button>
        )}
      </div>
    </Modal>
  );
}
