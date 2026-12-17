import {
  assetSearchText,
  localizedAsset,
  type AssetLocalization,
  type AssetText
} from '@keeco/contracts';
import { i18n } from '@keeco/shared/i18n';

export interface CapabilityItem extends Omit<AssetLocalization, 'description'> {
  id: string;
  title: string;
  description: AssetText;
  domain: string;
  enterpriseProvided?: boolean;
  registered?: boolean;
  unavailableReason?: string;
  sideEffect?: string;
  provider?: { id: string; name: string; kind: 'builtin' | 'plugin' };
}

const purposes: Record<string, string> = {
  'knowledge.bases.search': '查看可访问的知识库名称和基本信息。',
  'knowledge.search': '检索可访问的知识库内容及其来源。',
  'knowledge.sources.read': '读取搜索结果引用的原文片段。',
  'organization.people.search': '按姓名或邮箱查找可见的通讯录信息。',
  'organization.teams.search': '查找可见的企业团队信息。'
};
export function capabilityCopy(capability: CapabilityItem, language = i18n.language) {
  const text = localizedAsset(capability, language);
  return {
    title: text.name,
    purpose: language?.startsWith('en')
      ? text.description
      : (purposes[capability.id] ?? text.description)
  };
}

export function matchesCapability(capability: CapabilityItem, query: string) {
  return `${assetSearchText(capability)} ${capabilityCopy(capability).purpose} ${capability.id} ${capability.domain} ${capability.provider?.name ?? ''} ${capability.provider?.id ?? ''}`
    .toLocaleLowerCase()
    .includes(query.trim().toLocaleLowerCase());
}
