import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  getSessionGeneration,
  isSessionAttemptPending,
  onSessionChange
} from '@keeco/shared/api/session';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import type { DeviceRuntimeProps, HomeSelection } from '@keeco/shared/pluginUI/deviceRuntime';

type Take = NonNullable<Awaited<ReturnType<DeviceRuntimeProps['bind']>>>;

/** An incoming system invocation always targets the personal home composer. Keep the
 * optional selection out of the event, router state, history and remote composers. */
export default function AssistantRuntime({
  ownerId,
  packageKey,
  lifetime,
  bind,
  publish
}: DeviceRuntimeProps) {
  const [entry, setEntry] = useState<HomeSelection>();
  const navigate = useNavigate();
  const location = useLocation();
  const atHome = location.pathname === '/' && !location.search && !location.state;
  const home = useRef<{ active: boolean; open: () => void }>(undefined);
  useLayoutEffect(() => {
    home.current = {
      active: atHome,
      open: () => {
        if (!atHome) void navigate('/');
      }
    };
  }, [atHome, navigate]);

  // The first successful /me marks the session present after the child mounts.
  // Its principal can stay identical, so owner props alone won't rearm this listener.
  const generation = useSyncExternalStore(onSessionChange, getSessionGeneration);
  useLayoutEffect(() => {
    setEntry(undefined);
    let suspended = false;
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    let requested = false;
    let awaiting = false;
    let revision = 0;
    const live = (token = revision) =>
      token === revision &&
      !suspended &&
      !lifetime.aborted &&
      !signal.aborted &&
      generation === getSessionGeneration() &&
      !isSessionAttemptPending();
    const clear = () => {
      awaiting = false;
      setEntry(undefined);
    };
    const finish = () => {
      clear();
      if (requested) void check();
    };
    const take = async (invoke: Take, token: number) => {
      if (!awaiting || !live(token) || document.hidden) return;
      try {
        const result = await invoke({});
        if (!live(token)) return;
        const { mobileDeviceValues } = await import('@keeco/contracts/mobile-device');
        if (!live(token)) return;
        const data =
          result.status === 'completed' && mobileDeviceValues['assistant.take'].parse(result.data);
        if (!data || !data.pending) return finish();
        // The composer may have unmounted while the system was replying. Only a
        // currently visible personal composer can apply the result, once.
        let delivered = false;
        setEntry({
          ownerId,
          receive: (append) => {
            if (delivered || !live(token) || document.hidden || !home.current?.active) return;
            delivered = true;
            append(data.text);
            finish();
          }
        });
      } catch {
        if (live(token)) finish();
      }
    };
    async function check() {
      if (!live() || document.hidden) return;
      if (checking || awaiting) {
        requested = true;
        return;
      }
      requested = false;
      const token = ++revision;
      checking = true;
      try {
        const { describeMobileDevice } = await import('@keeco/shared/api/mobileDevice');
        if (!live()) return;
        const description = await describeMobileDevice(signal);
        if (
          !live(token) ||
          document.hidden ||
          !description.assistantPending ||
          !description.actions.includes('assistant.take')
        )
          return;
        const invoke = await bind('assistant.take', signal);
        if (!live(token) || document.hidden || !invoke) return;
        awaiting = true;
        let claimed = false;
        setEntry({
          ownerId,
          receive: () => {
            if (claimed || document.hidden || !live(token) || !home.current?.active) return;
            claimed = true;
            void take(invoke, token);
          }
        });
        home.current?.open();
      } catch {
        // The host keeps unclaimed requests. Resume or a new invocation rechecks.
      } finally {
        checking = false;
        if (requested && !awaiting && live()) void check();
      }
    }
    const resume = (event: Event) => {
      if (document.hidden || !live()) return;
      if (awaiting) {
        if (event.type === 'keeco:assistant-available') home.current?.open();
        setEntry((existing) => existing && { ...existing });
      }
      void check();
    };
    const unregister = registerPluginDeactivation({ packageKey }, async () => {
      suspended = true;
      revision++;
      clear();
      return () => {
        suspended = false;
        void check();
      };
    });
    const logout = onSessionChange(() => {
      if (!live()) {
        controller.abort();
        clear();
      }
    });
    void check();
    window.addEventListener('keeco:assistant-available', resume);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    return () => {
      controller.abort();
      unregister();
      logout();
      window.removeEventListener('keeco:assistant-available', resume);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
    };
  }, [generation, ownerId, packageKey, lifetime, bind]);
  useLayoutEffect(() => {
    if (atHome && entry?.ownerId === ownerId) return publish(entry);
  }, [entry, ownerId, atHome, publish]);
  return null;
}
