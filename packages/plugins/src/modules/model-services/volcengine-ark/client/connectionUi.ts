import type { ArkConnectionEndpoint } from '../contracts';
import type { ModelServiceConnectionUi } from '@keeco/shared/modelServiceConnectionUi';
import { ArkConnectionControl } from './ConnectionAuthorization';
import { ArkFoundationDirectory } from './FoundationDirectory';

// Ark profile selection and the media directory are available before a model is enabled.
export const arkConnectionUi = {
  standard: {
    Authorization: ArkConnectionControl,
    Directory: ArkFoundationDirectory
  },
  coding: { Authorization: ArkConnectionControl }
} satisfies Partial<Record<ArkConnectionEndpoint, ModelServiceConnectionUi>>;
