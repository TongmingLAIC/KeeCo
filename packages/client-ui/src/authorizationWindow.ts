// Reserve a browser tab during the click, before the CLI asynchronously returns its URL.
// Desktop hosts deny blank tabs but handle the subsequent HTTPS open in the system browser.
export function reserveAuthorizationWindow() {
  let popup: Window | null = null;
  try {
    popup = window.open('about:blank', '_blank');
    if (popup) popup.opener = null;
  } catch {
    /* fallback link remains */
  }
  return {
    navigate(url: string) {
      if (popup && !popup.closed) {
        popup.location.replace(url);
        popup = null;
      } else window.open(url, '_blank', 'noopener,noreferrer');
    },
    cancel() {
      if (popup && !popup.closed) popup.close();
      popup = null;
    }
  };
}
