import type { SpeechCaptureBinding } from './useStreamingSpeechInput';

export function testCaptureBinding() {
  let active = true;
  const leases = new Set<() => Promise<void>>();
  const binding: SpeechCaptureBinding = {
    assertActive() {
      if (!active) throw new Error('Recording unavailable');
    },
    acquire(close) {
      binding.assertActive();
      leases.add(close);
      return () => leases.delete(close);
    }
  };
  return {
    binding,
    async remove() {
      active = false;
      await Promise.all([...leases].map((close) => close()));
    }
  };
}
