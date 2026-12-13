import type {
  LocalizedText,
  ModelConnectionTextKey,
  ModelEndpointConnection,
  ModelServicePresentation
} from '@keeco/contracts/omniroute/model-service-setup';
import { llmProviderLogoRecords, type BrandLogoRecord } from './brandLogos';
import { i18n } from './i18n';
import { interfaceCopy } from './interfaceCopy';

/** Text a Model service declares, in the interface language when it declares one. */
export function modelServiceText(text: string, texts?: LocalizedText) {
  const language = i18n.resolvedLanguage || i18n.language;
  return (language && texts?.[language]) || interfaceCopy(text);
}

/** Connection text an endpoint declares, in the interface language when it declares one. */
export function modelConnectionText(
  connection: ModelEndpointConnection | undefined,
  key: ModelConnectionTextKey
) {
  const text = connection?.[key];
  if (!text) return undefined;
  const texts = Object.entries(connection.i18n ?? {}).flatMap(([language, declared]) =>
    declared[key] ? [[language, declared[key]] as const] : []
  );
  return modelServiceText(text, Object.fromEntries(texts));
}

/** The image a service ships, else the host mark it names. */
export function modelServiceLogo(
  name: string,
  presentation?: ModelServicePresentation
): BrandLogoRecord | undefined {
  if (presentation?.icon)
    return {
      key: name,
      category: 'llm',
      name,
      src: presentation.icon,
      sourceUrl: '',
      aliases: [],
      tone: ''
    };
  return presentation?.mark ? llmProviderLogoRecords[presentation.mark] : undefined;
}
