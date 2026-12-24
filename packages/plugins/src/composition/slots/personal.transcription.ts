import type { AsrAccountCipher, AsrRouteService, AsrStreamClient } from '@keeco/asr';
import type { Context } from '@keeco/cordis';
import type { PluginRegistration } from '../mount.js';

export interface PersonalTranscription {
  registration(secrets: AsrAccountCipher): PluginRegistration;
  service(context: Context):
    | (AsrRouteService & {
        ownStream<T extends { client: AsrStreamClient }>(open: () => Promise<T>): Promise<T>;
      })
    | undefined;
}
