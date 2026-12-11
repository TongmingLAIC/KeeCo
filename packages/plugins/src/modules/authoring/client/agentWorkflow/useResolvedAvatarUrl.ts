import { readAgentAttachmentBlob } from '@keeco/shared/api';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';

const AVATAR_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Resolves a server-side avatar reference to a display URL. Static
 * library paths render directly; `attachment:<id>` refs must go through the
 * authenticated blob transport — pointing <img src> at the download URL
 * drops the auth headers, so it never loads.
 */
export function useResolvedAvatarUrl(avatarRef: string | null | undefined) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [url, setUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!avatarRef) {
      setUrl(undefined);
      return;
    }
    if (avatarRef.startsWith('/')) {
      setUrl(avatarRef);
      return;
    }
    const attachmentId = avatarRef.startsWith('attachment:')
      ? avatarRef.slice('attachment:'.length)
      : '';
    if (!attachmentId) {
      setUrl(undefined);
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | undefined;
    let active = true;
    readAgentAttachmentBlob(attachmentId, controller.signal, AVATAR_PREVIEW_MAX_BYTES)
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (active) setUrl(undefined);
      });
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [avatarRef]);
  return url;
}
