import { i18n } from './i18n';
import { useSyncExternalStore } from 'react';

const subscribeLanguage = (changed: () => void) => {
  i18n.on('languageChanged', changed);
  return () => {
    i18n.off('languageChanged', changed);
  };
};
const currentLanguage = () => i18n.resolvedLanguage || i18n.language || 'zh-CN';
/** Shared by desktop, responsive Web and the mobile shell; never used as a component key. */
export function useInterfaceLanguage() {
  return useSyncExternalStore(subscribeLanguage, currentLanguage, currentLanguage);
}
/** Fixed interface copy only. Source phrases are translation keys, never entity or policy identifiers.
 * Do not pass user content, raw errors, tool output or persisted execution instructions here. */
export function interfaceCopy(
  source: string,
  values?: Record<string, string | number | null | undefined>,
  language = i18n.language
): string {
  const key = source.trim();
  if (!key) return source;
  if (!values && i18n.isInitialized && (language === 'zh-CN' || language === 'en-US')) {
    const label: unknown = i18n.getResource(language, 'interface', key, { keySeparator: false });
    if (typeof label === 'string' && !label.includes('{{') && !label.includes('$t(')) {
      return key === source ? label : source.replace(key, () => label);
    }
    if (label === undefined && language === 'zh-CN' && !key.includes('{{') && !key.includes('$t('))
      return source;
  }
  const translated =
    i18n.t(key, {
      ns: 'interface',
      keySeparator: false,
      nsSeparator: false,
      lng: language,
      defaultValue: key,
      ...values
    }) ?? key;
  return (
    source.slice(0, source.indexOf(key)) +
    translated +
    source.slice(source.indexOf(key) + key.length)
  );
}
