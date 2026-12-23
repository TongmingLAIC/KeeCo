import { optionalContribution } from './discovery';
import type { QueryOpts } from '@keeco/shared/hooks/querySupport';
import type { ApiError } from '@keeco/shared/api';
import type { UseMutationOptions, UseQueryResult, UseMutationResult } from '@tanstack/react-query';
import type {
  AsrProviderKey,
  AsrSettings,
  UpdateAsrSettingsRequest
} from '@keeco/shared/api/types/asrSettings';

export interface SpeechAdmin {
  asrProviderKeys: AsrProviderKey[];
  asrProviderFields: Record<
    AsrProviderKey,
    Array<{
      name: string;
      secret?: boolean;
      required?: boolean;
      placeholder?: string;
    }>
  >;
  useAsrSettings(
    tenantId: string,
    options?: QueryOpts<AsrSettings>
  ): UseQueryResult<AsrSettings, ApiError>;
  useUpdateAsrSettings(
    tenantId: string,
    options?: UseMutationOptions<AsrSettings, ApiError, UpdateAsrSettingsRequest>
  ): UseMutationResult<AsrSettings, ApiError, UpdateAsrSettingsRequest, unknown>;
}

export const speechAdmin = optionalContribution<SpeechAdmin>(
  'speech.admin',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/speech.admin.ts',
    { eager: true, import: 'default' }
  )
);
