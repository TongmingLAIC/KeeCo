import { useEffect, useState, type ReactNode } from 'react';
import { Context } from '@keeco/cordis';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
import { SpeechComposerAction } from './SpeechComposerAction';
import { SpeechModelSlot } from './SpeechModelSlot';
import { testCaptureBinding } from './testCaptureBinding';

export function RecordingTestHost({ children }: { children: ReactNode }) {
  const [{ root, registry }] = useState(() => {
    const root = new Context();
    const registry = new UISurfaceRegistry(root);
    return { root, registry };
  });
  useEffect(() => {
    const capture = testCaptureBinding();
    const source = {
      bundledPluginKey: 'keeco.meeting',
      moduleId: 'keeco.meeting',
      version: '0.1.0',
      generation: 'test'
    };
    const actions = registry.registerSlot(
      root,
      source,
      { name: 'composer.actions', id: 'keeco.recording' },
      async () => (owner) => (
        <SpeechComposerAction {...owner} binding={capture.binding} microphoneBusy={false} />
      )
    );
    const model = registry.registerSlot(
      root,
      source,
      { name: 'plugin.model', key: 'speech-transcription' },
      async () => SpeechModelSlot
    );
    return () => {
      actions();
      model();
      void capture.remove();
    };
  }, [root, registry]);
  return <UISurfaceProvider value={registry}>{children}</UISurfaceProvider>;
}
