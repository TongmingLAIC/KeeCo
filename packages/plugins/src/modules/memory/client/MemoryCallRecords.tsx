import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { NotebookText } from 'lucide-react';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { useEffect, useState } from 'react';
import { Button } from '@keeco/components/basic';
import { memoryCallRecordSchema, type MemoryCallRecord } from '@keeco/contracts';
import { apiQuery } from '@keeco/shared/api/client';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import { useSurfaceSignal } from '@keeco/shared/pluginUI/index';

/** Mounted only by a recorded memory event. Content is reauthorized each time it opens. */
export default function MemoryCallRecords({
  sessionId,
  itemId
}: {
  sessionId: string;
  itemId: string;
}) {
  useInterfaceLanguage();
  const signal = useSurfaceSignal();
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{
    key: string;
    record?: MemoryCallRecord;
    error?: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const key = `${sessionId}:${itemId}`;
  const record = loaded?.key === key ? loaded.record : undefined;
  const error = loaded?.key === key && loaded.error;
  useEffect(() => {
    if (!open) return;
    let active = true;
    const request = new AbortController();
    setLoaded(undefined);
    void apiQuery(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/memory-calls/${encodeURIComponent(itemId)}`,
      {
        signal: signal ? AbortSignal.any([signal, request.signal]) : request.signal
      }
    )
      .then((value) => {
        if (active) setLoaded({ key, record: memoryCallRecordSchema.parse(value) });
      })
      .catch(() => {
        if (active) setLoaded({ key, error: true });
      });
    return () => {
      active = false;
      request.abort();
    };
  }, [open, sessionId, itemId, key, retry, signal]);
  return (
    <Disclosure
      className="sess-memory-event"
      data-kind="memory"
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (!event.currentTarget.open) setLoaded(undefined);
      }}
    >
      <Disclosure.Summary>
        <NotebookText size={16} aria-hidden />
        {interfaceCopy('已载入记忆')}
      </Disclosure.Summary>
      {open ? (
        error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {interfaceCopy('记忆记录读取失败或已无访问权限。')}{' '}
            <Button type="text" onClick={() => setRetry((value) => value + 1)}>
              {interfaceCopy('重试')}
            </Button>
          </StatusNotice>
        ) : !record ? (
          <ContentState busy title={interfaceCopy('正在读取记忆')} />
        ) : (
          <>
            {record.state !== 'entered' ? (
              <StatusNotice as="p" tone="info" role="status">
                {interfaceCopy('此调用未留存可核验的记忆记录')}
              </StatusNotice>
            ) : null}
            {record.restricted ? (
              <StatusNotice as="p" tone="info" role="status">
                {interfaceCopy('部分记忆当前不可查看。')}
              </StatusNotice>
            ) : null}
            {record.recordedAt && (
              <p className="sess-memory-recorded">
                {interfaceCopy('记录于 ')}
                <time dateTime={record.recordedAt}>{formatDateTime(record.recordedAt)}</time>
              </p>
            )}
            {record.policy && (
              // The record names which policy (id + version) selected the
              // memory; the panel must not drop how it was chosen.
              <p className="sess-memory-policy">
                {interfaceCopy('记忆策略 · {{v0}} v{{v1}}', {
                  v0: record.policy.id,
                  v1: record.policy.version
                })}
              </p>
            )}
            {record.state === 'entered' && !record.restricted && !record.materials.length ? (
              <p>{interfaceCopy('本次没有载入记忆')}</p>
            ) : null}
            {record.state === 'entered'
              ? record.materials.map((material) => (
                  <section key={JSON.stringify(material.source)}>
                    <strong>
                      {interfaceCopy(material.label)}
                      {material.private ? ` · ${interfaceCopy('私密')}` : ''}
                    </strong>
                    <p className="sess-memory-text">{material.text}</p>
                  </section>
                ))
              : null}
          </>
        )
      ) : null}
    </Disclosure>
  );
}
