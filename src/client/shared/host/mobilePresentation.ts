export function androidPresentation() {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}
