import type { SpeechAdmin } from '@keeco/shared/pluginUI/speechAdmin';
import { asrProviderKeys, asrProviderFields } from '../api/asrSettings';
import { useAsrSettings, useUpdateAsrSettings } from '../hooks/settings';

export default {
  value: {
    asrProviderKeys,
    asrProviderFields,
    useAsrSettings,
    useUpdateAsrSettings
  } satisfies SpeechAdmin
};
