import { useId, useState } from 'react';
import type { KnowledgeSourcePreview } from '@keeco/contracts';
import { Alert, Button, Checkbox, Form, Input, Modal } from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function useKnowledgeSource(onAdded: (name: string) => void | Promise<void>) {
  const [listing, setListing] = useState('');
  const [name, setName] = useState('');
  const [preview, setPreview] = useState<KnowledgeSourcePreview>();
  const [selectedHosts, setSelectedHosts] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const suggestedHosts = preview?.imageHosts ?? [];
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (preview) {
        const source = await apiCommand<{ name: string }>(
          '/api/v1/knowledge-subscription/sources',
          {
            listing: preview.listing,
            name: name.trim(),
            ...(selectedHosts.length ? { imageHosts: selectedHosts } : {})
          }
        );
        await onAdded(source.name);
      } else {
        const result = await apiCommand<KnowledgeSourcePreview>(
          '/api/v1/knowledge-subscription/sources/preview',
          { listing: listing.trim() }
        );
        setPreview(result);
        if (!name.trim()) setName(new URL(result.listing).hostname.slice(0, 100));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('操作失败，请重试。'));
    } finally {
      setBusy(false);
    }
  };
  return {
    listing,
    setListing,
    name,
    setName,
    preview,
    setPreview,
    selectedHosts,
    setSelectedHosts,
    busy,
    error,
    setError,
    suggestedHosts,
    submit
  };
}

export function KnowledgeSourceDialog({
  onCancel,
  onAdded
}: {
  onCancel(): void;
  onAdded(name: string): void;
}) {
  const id = useId();
  const {
    listing,
    setListing,
    name,
    setName,
    preview,
    setPreview,
    selectedHosts,
    setSelectedHosts,
    busy,
    error,
    setError,
    suggestedHosts,
    submit
  } = useKnowledgeSource(onAdded);
  return (
    <Modal
      open
      onCancel={() => {
        if (!busy) onCancel();
      }}
      title={copy('添加新闻来源')}
      overlaySize="compact"
      footer={
        <>
          <Button type="text" disabled={busy} onClick={onCancel}>
            {copy('取消')}
          </Button>
          {preview && (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => {
                setPreview(undefined);
                setSelectedHosts([]);
                setError('');
              }}
            >
              {copy('重新预览')}
            </Button>
          )}
          <Button
            variant="solid"
            color="primary"
            form={id}
            htmlType="submit"
            loading={busy}
            disabled={!listing.trim() || (!!preview && !name.trim())}
          >
            {copy(preview ? '添加来源' : '预览文章')}
          </Button>
        </>
      }
    >
      <Form id={id} layout="vertical" onFinish={() => void submit()} disabled={busy}>
        <Form.Item label={copy('栏目、RSS 或 Atom 网址')} htmlFor={id + '-url'} required>
          <Input
            id={id + '-url'}
            autoFocus
            type="url"
            placeholder="https://…"
            maxLength={2048}
            value={listing}
            onChange={(event) => {
              setListing(event.target.value);
              setPreview(undefined);
              setSelectedHosts([]);
              setName('');
              setError('');
            }}
          />
        </Form.Item>
        {preview && (
          <>
            <Form.Item label={copy('来源名称')} htmlFor={id + '-name'} required>
              <Input
                id={id + '-name'}
                maxLength={100}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Form.Item>
            <p className="knowledge-preview-title">{copy('可采集的文章')}</p>
            <ul className="knowledge-source-preview">
              {preview.articles.map((article) => (
                <li key={article.url}>
                  <a href={article.url} target="_blank" rel="noreferrer">
                    {article.title}
                  </a>
                </li>
              ))}
            </ul>
            {!!suggestedHosts.length && (
              <fieldset className="knowledge-image-host-suggestions">
                <legend>{copy('文章配图域名')}</legend>
                <p>{copy('添加来源后，勾选的域名会立即加入配图 CDN 列表，供所有订阅方案使用。')}</p>
                {suggestedHosts.map((host) => (
                  <Checkbox
                    key={host}
                    checked={selectedHosts.includes(host)}
                    disabled={busy}
                    onChange={(event) =>
                      setSelectedHosts((hosts) =>
                        event.target.checked
                          ? [...hosts, host]
                          : hosts.filter((item) => item !== host)
                      )
                    }
                  >
                    {host}
                  </Checkbox>
                ))}
              </fieldset>
            )}
          </>
        )}
        {error && <Alert type="error" title={error} />}
      </Form>
    </Modal>
  );
}
