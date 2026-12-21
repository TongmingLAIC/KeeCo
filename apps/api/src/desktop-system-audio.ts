import type { DesktopPluginGate } from './desktop-system-plugins.js';

type AudioGate = Pick<DesktopPluginGate, 'enabled' | 'onChange' | 'onStop' | 'acquire'>;

/** The desktop process owns display capture. The backend alone can admit an installation. */
export function bindSystemAudio(gate: AudioGate | undefined, publish: (enabled: boolean) => void) {
  let generation = 0;
  let closed = false;
  let announced: boolean | undefined;
  const announce = (enabled: boolean) => {
    if (announced === enabled) return;
    announced = enabled;
    publish(enabled);
  };
  const refresh = () => announce(!closed && gate?.enabled() === true);
  const stop = () => {
    generation++;
    announce(false);
  };
  const offStop = gate?.onStop(stop);
  const offChange = gate?.onChange?.(refresh);
  refresh();
  return {
    async authorize() {
      const current = generation;
      try {
        if (closed || !gate?.enabled()) return false;
        const use = await gate.acquire('system.audio.capture');
        return current === generation && !use.signal.aborted && gate.enabled();
      } catch {
        return false;
      }
    },
    close() {
      closed = true;
      offChange?.();
      offStop?.();
      stop();
    }
  };
}
