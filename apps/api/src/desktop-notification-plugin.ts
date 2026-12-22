import type { AgendaReminderBatch, AgendaReminderReceipt } from '@keeco/contracts';
import type { DesktopPluginGate } from './desktop-system-plugins.js';
import { PluginUnavailableError } from './plugin-errors.js';

type Sync = (batch: AgendaReminderBatch) => Promise<AgendaReminderReceipt>;

/** Only the OS handoff belongs to this installation. Agenda owns scheduling and receipts. */
export function desktopNotificationSync(gate: DesktopPluginGate, send: Sync): Sync {
  let pending = Promise.resolve();
  function dispatch(batch: AgendaReminderBatch, signal?: AbortSignal) {
    const sent = pending.then(() => {
      if (signal?.aborted) throw new PluginUnavailableError();
      return send(batch);
    });
    // A revoke must clear the OS queue after a send already handed to the host,
    // without waiting on a plugin assertion that itself can need the lifecycle lock.
    pending = sent.then(
      () => {},
      () => {}
    );
    return sent;
  }
  gate.onStop(async () => {
    // The desktop also expires reminders when its backend heartbeat stops.
    // A lost connection must not prevent disabling this installation.
    await dispatch({ accountId: null, reminders: [] }).catch(() => {});
  });
  return async (batch) => {
    if (batch.accountId === null && !batch.reminders.length) return dispatch(batch);
    if (!gate.enabled()) return { supported: false, shown: [], failed: [] };
    const use = await gate.acquire('system.notifications.deliver');
    if (batch.accountId !== use.owner.ownerId) throw new PluginUnavailableError();
    const receipt = await dispatch(batch, use.signal);
    await use.assert();
    return receipt;
  };
}
