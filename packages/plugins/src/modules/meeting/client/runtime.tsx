import { createContext, useContext, useSyncExternalStore, lazy } from 'react';
import { UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import { MeetingUIRegistry, createMeetingUIPlugin } from './registry';
import type { ComposerActionsOwner } from '@keeco/client-ui';
import { MeetingRuntimeProvider, MeetingRuntimeScopes, useMeetingCaptureActive } from './resident';
import { SpeechServicesContext } from '@keeco/shared/pluginUI/speech';
import { meetingSpeech } from '@keeco/shared/pluginUI/meetingSpeech';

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
      if (meetingSpeech) {
        const speech = meetingSpeech;
        const VoiceSettings = lazy(async () => ({ default: await speech.settings() }));
        ctx.slots.register({ name: 'composer.actions', id: 'keeco.recording' }, async () => {
          const SpeechComposerAction = await speech.composer();
          function Dictation(owner: ComposerActionsOwner) {
            const binding = useMeetingUIBinding();
            const microphoneBusy = useMeetingCaptureActive();
            return (
              <SpeechComposerAction
                {...owner}
                binding={binding}
                microphoneBusy={microphoneBusy}
                actions={owner.actions.filter(
                  (action) => (action.contributionKey ?? action.id) === 'keeco.meeting'
                )}
              />
            );
          }
          return (owner) => (
            <MeetingUIContext.Provider value={registry}>
              <SpeechServicesContext.Provider value={speech.speechServices}>
                <MeetingRuntimeProvider runtime={runtime} resident={false}>
                  <Dictation {...owner} />
                </MeetingRuntimeProvider>
              </SpeechServicesContext.Provider>
            </MeetingUIContext.Provider>
          );
        });
        ctx.slots.register(
          { name: 'plugin.settings', key: 'speech' },
          async () =>
            ({ purpose }) => (
              <VoiceSettings
                purpose={purpose === 'meeting' ? 'meeting' : 'dictation'}
                showIntro={false}
              />
            )
        );
        ctx.slots.register({ name: 'plugin.model', key: 'speech-transcription' }, speech.selector);
      }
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
