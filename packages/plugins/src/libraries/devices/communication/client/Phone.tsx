import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
export function Time({ at }: { at: string }) {
  const locale = useInterfaceLanguage();
  return (
    <time dateTime={at}>
      {new Date(at).toLocaleString(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })}
    </time>
  );
}
export function digits(raw: string) {
  return raw.trim().replace(/[ ()-]/gu, '');
}
