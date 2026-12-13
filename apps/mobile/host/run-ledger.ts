/**
 * M2 device-local Run ledger adaptation (A05 host side, design E/07).
 *
 * M2 is "M1 plus a device-local Run/call ledger". This module is that seam and
 * nothing more: it opens the SAME SQLite ledger the desktop personal-local
 * runtime uses (`SqliteRunStore` + `LocalRunLedger` +
 * `SqlRunToolApprovalPort`, all over A02's frozen `SqliteDriverPort`) on a
 * mobile/restricted-device host, with no Cordis Context, no model target and
 * no execution pump. A Run written here stays pending in the durable ledger
 * until some driver acts on it; nothing fabricates a result.
 *
 * Honest preconditions, each owned by someone else and stated rather than
 * worked around:
 *
 * - The sessions domain (`agent_session_mappings` and friends) belongs to A03's
 *   session store; this opener calls the host's `prepareSessions` after the
 *   agent-runtime schema exists, because the ledger's session queries need it.
 * - `@keeco/agent-runtime` and `@keeco/plugin-platform` import Node builtins
 *   (`node:crypto`, `node:util`) in unrelated modules, so M2 needs a
 *   Node-compatible device runtime (or a bundler shim). The bridge itself stays
 *   Node-free; this adaptation does not claim otherwise.
 * - Cross-process exclusion is the host's `exclusive` claim and `open()` is
 *   single-owner, exactly as on the desktop.
 *
 * Not re-exported from the browser-safe barrel: an M0/M1 host must never pull
 * the ledger stack into a PWA bundle.
 */

import { SqliteRunStore } from '@keeco/agent-runtime';
import { SqlRunToolApprovalPort, type LocalRunLedger } from '@keeco/plugin-platform';
import { localRunLedger } from './local-run-ledger.js';
import {
  assertSqliteDriverShape,
  sqliteEngine,
  type SqliteDriverPort
} from '@keeco/storage/driver';

export interface MobileRunLedgerPorts {
  /** The neutral RunStore the rest of the runtime codes against. */
  readonly store: SqliteRunStore;
  /** Call/intent/receipt authority. */
  readonly ledger: LocalRunLedger;
  /** Tool approval rows, polled by the host. */
  readonly approvals: SqlRunToolApprovalPort;
}

export interface MobileRunLedgerOptions {
  /** Writer lease window, same default as the desktop composition (30 s). */
  leaseMs?: number;
  /** Approval poll interval; the host owns the clock that drives it. */
  approvalPollMs?: number;
  /**
   * Applies the sessions-domain schema on the SAME driver. Called after the
   * agent-runtime migration, so a host can open A03's session stores here
   * without a second owner.
   */
  prepareSessions: (context: { readonly database: SqliteDriverPort }) => Promise<void>;
}

/**
 * Opens the device-local ledger. Fails closed on a driver that does not carry
 * the port's method surface; the caller must already have resolved M2 (a host
 * that cannot report `local_execution` must not reach this function).
 */
export async function openMobileRunLedger(
  database: SqliteDriverPort,
  options: MobileRunLedgerOptions
): Promise<MobileRunLedgerPorts> {
  assertSqliteDriverShape(database);
  if (typeof options.prepareSessions !== 'function') {
    throw new TypeError('openMobileRunLedger requires prepareSessions()');
  }
  // agent-runtime domain first: the sessions stores borrow the same tables.
  const store = await SqliteRunStore.open(database);
  await options.prepareSessions({ database });
  const ledger = localRunLedger(database, {
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs })
  });
  const approvals = new SqlRunToolApprovalPort(sqliteEngine(database), {
    ...(options.approvalPollMs === undefined ? {} : { pollMs: options.approvalPollMs })
  });
  return { store, ledger, approvals };
}

/**
 * What an M2 host may claim once the ledger is open. Deliberately narrower than
 * the desktop runtime: no background residency, no plugin shell, no offline
 * model, and no execution that this host has not been given a target for.
 */
export function mobileRunLedgerCapabilities(): {
  deviceLocalLedger: true;
  backgroundResidency: false;
  pluginShell: false;
  offlineModel: false;
  executionRequiresTarget: true;
} {
  return {
    deviceLocalLedger: true,
    backgroundResidency: false,
    pluginShell: false,
    offlineModel: false,
    executionRequiresTarget: true
  };
}
