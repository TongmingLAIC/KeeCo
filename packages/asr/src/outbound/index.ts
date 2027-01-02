import type { AsrSettings, AsrStreamClient } from '../types.js';
import { AsrProviderError } from './queue.js';
import { dialXfyunRTASR } from './xfyun.js';
import { dialAliyunDashScope } from './dashscope.js';
import { dialOpenAICompatible } from './openai.js';

export { AsrProviderError } from './queue.js';
export { xfyunRTASRSignature, parseXfyunRTASRMessage } from './xfyun.js';
export { dialAliyunDashScopeAt, parseDashScopeMessage } from './dashscope.js';
export { parseOpenAICompatibleMessage } from './openai.js';

/** Legacy outbound.ErrProviderUnsupported. */
export const ERR_ASR_PROVIDER_UNSUPPORTED = 'asr outbound: 不支持的提供方';

/** Legacy outbound.Dial: open a streaming ASR client for the settings. */
export function dialAsrProvider(settings: AsrSettings): Promise<AsrStreamClient> {
  switch (settings.provider) {
    case 'xfyun_rtasr':
      return dialXfyunRTASR(settings.config);
    case 'aliyun_dashscope':
      return dialAliyunDashScope(settings.config);
    case 'openai_compatible':
      return dialOpenAICompatible(settings.config);
    default:
      return Promise.reject(new AsrProviderError(settings.provider, '不支持的提供方'));
  }
}

export { dialXfyunRTASR, dialAliyunDashScope, dialOpenAICompatible };
