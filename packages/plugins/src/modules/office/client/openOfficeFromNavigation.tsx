import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { readOpenOfficeDocument, type OpenOfficeDocumentRequest } from './openOfficeDocument';
import { useOfficePreview } from './OfficePreview';

const pendingKey = 'keeco.open-office-document';

function remember(file: OpenOfficeDocumentRequest) {
  try {
    sessionStorage.setItem(pendingKey, JSON.stringify(file));
  } catch {
    /* The location state remains the request when storage is unavailable. */
  }
}

function remembered(): OpenOfficeDocumentRequest | null {
  try {
    return readOpenOfficeDocument({
      openOfficeDocument: JSON.parse(sessionStorage.getItem(pendingKey) ?? 'null')
    });
  } catch {
    return null;
  }
}

function forget() {
  try {
    sessionStorage.removeItem(pendingKey);
  } catch {
    /* A leftover request opens once more and is then removed. */
  }
}

/** Opens a document handed over by another page, then drops that one-time request. */
export function OpenOfficeFromNavigation({ resumePending = true }: { resumePending?: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const office = useOfficePreview();
  const opening = useRef<string | null>(null);
  useEffect(() => {
    const carried = readOpenOfficeDocument(location.state);
    const file = carried ?? (resumePending ? remembered() : null);
    if (!file || opening.current === file.documentId) return;
    if (resumePending) remember(file);
    opening.current = file.documentId;
    let cancelled = false;
    void Promise.resolve()
      .then(() => office.openOfficePreview(file))
      .then((opened) => {
        if (cancelled || !opened) {
          if (!cancelled) opening.current = null;
          return;
        }
        if (resumePending) forget();
        if (!carried) return;
        const rest = { ...(location.state as Record<string, unknown>) };
        delete rest.openOfficeDocument;
        navigate(
          { pathname: location.pathname, search: location.search },
          { replace: true, state: rest }
        );
      })
      .catch(() => {
        // The original preview owns the error; retain the handoff for a later retry.
        if (!cancelled) opening.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [
    location.pathname,
    location.search,
    location.state,
    navigate,
    office.openOfficePreview,
    resumePending
  ]);
  return null;
}
