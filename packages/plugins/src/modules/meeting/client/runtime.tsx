import { createContext, useContext, useSyncExternalStore, lazy } from 'react';
const VoiceSettings = lazy(async () => ({
  default: (await import('../../speech/client/VoiceInputSettings')).VoiceInputSettings
}));
import { UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import { MeetingUIRegistry, createMeetingUIPlugin } from './registry';
import { MeetingRuntimeProvider, MeetingRuntimeScopes } from './resident';
import { SpeechServicesContext } from '@keeco/shared/pluginUI/speech';
import { speechServices } from '../../speech/client/services';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';

export const MeetingUIContext = createContext<MeetingUIRegistry | null>(null);
const empty = () => undefined;
const noSubscribe = () => () => {};

/** No implicit root: the application mounts this projection from authenticated host facts. */
export function useMeetingUIBinding() {
  const registry = useContext(MeetingUIContext);
  const availability = useContext(UIAvailabilityContext);
  const binding = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? empty
  );
  return availability && !availability.ready ? undefined : binding;
}

export function bundledMeetingUIPlugin() {
  const capture = createMeetingUIPlugin({
    pluginKey: 'keeco.meeting',
    version: '0.1.0',
    contractVersion: 1,
    load: () => import('./surfaces')
  });
  return {
    name: 'keeco-recording-ui',
    inject: ['slots'],
    apply(ctx: import('@keeco/cordis').Context) {
      const registry = new MeetingUIRegistry(ctx);
      const runtime = new MeetingRuntimeScopes();
      ctx.plugin(capture);
      ctx.effect(() =>
        registerPluginDeactivation(
          { packageKey: '@keeco/plugins/meeting', bundledPluginKey: 'keeco.meeting' },
          async () => registry.snapshot()?.prepareDeactivation() ?? (() => {})
        )
      );
      for (const name of [
        'recording.controls',
        'recording.transcript',
        'recording.workspace',
        'recording.companion'
      ] as const)
        ctx.slots.declare({ name, kind: 'keyed', scope: 'session-maybe' });
      ctx.slots.register({ name: 'application.runtime', id: 'keeco.recording' }, async () => () => (
        <MeetingUIContext.Provider value={registry}>
          <MeetingRuntimeProvider runtime={runtime} />
        </MeetingUIContext.Provider>
      ));
      ctx.slots.register({ name: 'session.extensions', id: 'keeco.recording' }, async () => {
        const { MeetingExtension } = await import('./sessionExtension');
        return (owner) => (
          <MeetingUIContext.Provider value={registry}>
            <MeetingRuntimeProvider runtime={runtime} resident={false}>
              <MeetingExtension {...owner} />
            </MeetingRuntimeProvider>
          </MeetingUIContext.Provider>
        );
      });
      ctx.slots.register({ name: 'composer.actions', id: 'keeco.recording' }, async () => {
        const { SpeechComposerAction } = await import('../../speech/client/SpeechComposerAction');
        return (owner) => (
          <MeetingUIContext.Provider value={registry}>
            <SpeechServicesContext.Provider value={speechServices}>
              <MeetingRuntimeProvider runtime={runtime} resident={false}>
                <SpeechComposerAction
                  {...owner}
                  actions={owner.actions.filter(
                    (action) => (action.contributionKey ?? action.id) === 'keeco.meeting'
                  )}
                />
              </MeetingRuntimeProvider>
            </SpeechServicesContext.Provider>
          </MeetingUIContext.Provider>
        );
      });
      ctx.slots.register({ name: 'plugin.settings', key: 'speech' }, async () => ({ purpose }) => (
        <VoiceSettings
          purpose={purpose === 'meeting' ? 'meeting' : 'dictation'}
          showIntro={false}
        />
      ));
      ctx.slots.register(
        { name: 'plugin.model', key: 'speech-transcription' },
        async () => (await import('../../speech/client/SpeechModelSlot')).SpeechModelSlot
      );
      ctx.slots.register(
        { name: 'recording.controls', key: 'meeting' },
        async () => (await import('./surfaces')).MeetingControls
      );
      ctx.slots.register(
        { name: 'recording.transcript', key: 'meeting' },
        async () => (await import('./surfaces')).MeetingTranscript
      );
      ctx.slots.register(
        { name: 'recording.workspace', key: 'meeting' },
        async () => (await import('./surfaces')).MeetingRecordPane
      );
      ctx.slots.register(
        { name: 'recording.companion', key: 'meeting' },
        async () => (await import('./MeetingCompanion')).MeetingCompanion
      );
    }
  };
}
