import { giteeLogoUrl } from '@keeco/shared/assets/logos';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import authoring from '@keeco/plugins/authoring/icon.svg';
import device from '@keeco/plugins/device-execution/icon.svg';
import community from '@keeco/plugins/linkee-community/icon.svg';
import memory from '@keeco/plugins/memory/icon.svg';
import wechat from '@keeco/plugins/wechat/icon.svg';
import { capabilityMarks } from '@keeco/shared/assets/logos/capabilities';
const providerIcons = new Map([
  ['gitee', giteeLogoUrl],
  ['微信公众号', wechat],
  ['wechat', wechat],
  ['设备操作', device],
  ['device-execution', device],
  ['灵玑众忆', memory],
  ['memory', memory],
  ['keeco 创作', authoring],
  ['authoring', authoring],
  ['灵玑社区', community],
  ['linkee-community', community]
]);

export function sessionActionMark(provider: string) {
  const key = provider.toLowerCase();
  const logo = resolveCommunicationLogo(provider);
  const src = providerIcons.get(key) ?? logo?.src ?? capabilityMarks.plugin;
  const inset =
    src === giteeLogoUrl ||
    src === community ||
    logo?.key === 'feishu' ||
    logo?.key === 'tencent-meeting';
  return { src, inset };
}
