import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, StatusNotice } from '@keeco/components/basic';
import { readLocalFileEntry } from '@keeco/shared/api/localCatalog';
import { personalFileHref } from '@keeco/shared/domain/personalFileHref';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useFileOpen } from '@keeco/shared/pluginUI/fileNavigation';
import { useRemoteSession } from './SessionAccess';

export function LocalFileLink({ id, children }: { id: string; children: ReactNode }) {
  const remote = useRemoteSession();
  const openFile = useFileOpen();
  const controller = useRef<AbortController | undefined>(undefined);
  const [error, setError] = useState('');
  useEffect(() => () => controller.current?.abort(), [id, remote, openFile]);
  if (remote || hostCapability('mobileRuntime')) return children;
  if (!openFile) return <a href={personalFileHref({ kind: 'attachment', id })}>{children}</a>;
  async function open() {
    controller.current?.abort();
    const { signal } = (controller.current = new AbortController());
    setError('');
    try {
      const entry = await readLocalFileEntry(id, signal);
      if (!signal.aborted && (await openFile?.(entry)) === false)
        throw new Error(interfaceCopy('文件无法打开'));
    } catch (cause) {
      if (!signal.aborted)
        setError(cause instanceof Error ? cause.message : interfaceCopy('文件无法打开'));
    }
  }
  return (
    <>
      <Button type="link" inline onClick={open}>
        {children}
      </Button>
      {error && (
        <StatusNotice as="span" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </>
  );
}
