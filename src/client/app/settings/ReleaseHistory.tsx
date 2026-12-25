import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QrCode } from 'lucide-react';
import {
  historyUrl,
  parseReleaseHistory,
  releaseHistoryMaxBytes
} from '@keeco/contracts/download-publisher';
import { Button, ContentState, Modal, Popover, QRCode } from '@keeco/components/basic';
import { fetchDownloadPublisher } from '@keeco/shared/host/useApplicationDownloads';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { downloadPlatformNames } from '../components/DownloadPlatformIcon';
import './ReleaseHistory.css';

async function loadHistory(signal: AbortSignal) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const publisher = await fetchDownloadPublisher(request);
  if (!publisher) return null;
  const response = await fetch(historyUrl(publisher), {
    signal: request,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer'
  });
  if (response.status === 404) return null;
  if (!response.ok || Number(response.headers.get('content-length')) > releaseHistoryMaxBytes)
    throw new Error('release_history_unavailable');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > releaseHistoryMaxBytes) throw new Error('invalid_release_history');
  const records = parseReleaseHistory(JSON.parse(new TextDecoder().decode(bytes)), publisher)
    .map((record) => ({
      ...record,
      downloads: record.downloads.filter(
        ({ platform }) =>
          (platform !== 'ios' && platform !== 'android') ||
          publisher.mobilePlatforms.includes(platform)
      )
    }))
    .filter((record) => record.downloads.length);
  return { channel: publisher.channel, records };
}

export function ReleaseHistory() {
  const [open, setOpen] = useState(false);
  const language = useInterfaceLanguage();
  const title = interfaceCopy('版本历史与下载');
  const history = useQuery({
    queryKey: ['client-release-history'],
    queryFn: ({ signal }) => loadHistory(signal),
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false
  });
  return (
    <>
      <Button type="link" onClick={() => setOpen(true)} aria-haspopup="dialog">
        {title}
      </Button>
      <Modal
        open={open}
        title={title}
        overlaySize="reading"
        onCancel={() => setOpen(false)}
        footer={null}
      >
        {history.isPending ? (
          <ContentState busy title={interfaceCopy('正在读取版本…')} />
        ) : history.isError ? (
          <ContentState
            tone="error"
            title={interfaceCopy('无法读取版本历史。')}
            actions={
              <Button onClick={() => void history.refetch()} disabled={history.isFetching}>
                {interfaceCopy('重试')}
              </Button>
            }
          />
        ) : !history.data?.records.length ? (
          <ContentState title={interfaceCopy('当前频道暂无版本历史。')} />
        ) : (
          <ol className="release-history">
            {history.data.records.map(({ publishedAt, version, build, notes, downloads }) => (
              <li
                key={[publishedAt, version, build, downloads[0]?.platform, downloads[0]?.url].join(
                  ':'
                )}
              >
                <header>
                  <strong>
                    {version}
                    {build && ' (' + build + ')'}
                  </strong>
                  <time dateTime={publishedAt}>
                    {new Date(publishedAt).toLocaleString(language, {
                      dateStyle: 'medium',
                      timeStyle: 'short'
                    })}
                  </time>
                </header>
                {notes && <p>{notes}</p>}
                <div className="release-downloads">
                  {downloads.map(({ platform, arch, format, url }) => {
                    const name = platform === 'macos' ? 'macOS' : downloadPlatformNames[platform];
                    const kind =
                      format === 'store'
                        ? history.data?.channel === 'beta'
                          ? 'TestFlight'
                          : 'App Store'
                        : format;
                    const label = [name, arch, kind].filter(Boolean).join(' · ');
                    return (
                      <span key={[platform, arch, format].join(':')}>
                        <a href={url} target="_blank" rel="noopener noreferrer">
                          {label}
                        </a>
                        <Popover trigger="click" content={<QRCode value={url} size={160} />}>
                          <Button
                            type="text"
                            aria-label={interfaceCopy('{{v0}} 下载二维码', { v0: label })}
                            icon={<QrCode size={16} aria-hidden />}
                          />
                        </Popover>
                      </span>
                    );
                  })}
                </div>
              </li>
            ))}
          </ol>
        )}
        <a href="/docs/app/changelog" target="_blank" rel="noopener noreferrer">
          {interfaceCopy('更新记录')}
        </a>
      </Modal>
    </>
  );
}
