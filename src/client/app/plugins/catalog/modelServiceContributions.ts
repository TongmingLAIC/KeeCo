/** Composition edge: ArkCLI sign-in and the media directory must work before a connection exists. */
import { arkModelServiceId } from '@keeco/plugins/volcengine-ark/contracts';
import { arkConnectionUi } from '@keeco/plugins/volcengine-ark/client';

export const modelServiceConnectionContributions = {
  [arkModelServiceId]: arkConnectionUi
};
