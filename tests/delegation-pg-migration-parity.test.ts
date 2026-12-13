import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// The PostgreSQL suites build their schemas from these constants by hand, so
// the migrations must stay pinned to them.
import {
  DELEGATION_INBOX_CANCELLATIONS_PG_DDL,
  DELEGATION_INBOX_PG_DDL,
  DELEGATION_PREPARATION_PG_DDL,
  DELEGATION_OUTBOX_PG_DDL,
  DELEGATION_UNPRICED_CALLS_PG_DDL,
  DELEGATION_USAGE_PG_DDL
} from './helpers/delegation-pg-ddl.js';

/**
 * Migration 0275 ↔ exported twin DDL parity (A01, no database required).
 *
 * The PG adapters never issue DDL at runtime; the numbered migration is the
 * only thing that ever creates these tables in the shared schema. If either
 * side drifts (a constant edited without the migration, or the migration
 * hand-edited away from a constant), the fail-closed initialize() probe and
 * the real schema silently disagree — this suite is the guard. Order matters
 * too: tests/delegation-inbox-outbox-pg.test.ts applies inbox → outbox →
 * usage and the migration must keep that order.
 */

const MIGRATION = readFileSync(resolve('migrations/0275_delegations.sql'), 'utf8');

describe('delegation PG migration parity (0275)', () => {
  it('contains each exported twin DDL verbatim', () => {
    expect(MIGRATION).toContain(DELEGATION_INBOX_PG_DDL);
    expect(MIGRATION).toContain(DELEGATION_OUTBOX_PG_DDL);
    expect(MIGRATION).toContain(DELEGATION_USAGE_PG_DDL);
  });

  it('keeps the pinned application order: inbox, then outbox, then usage', () => {
    const inbox = MIGRATION.indexOf(DELEGATION_INBOX_PG_DDL);
    const outbox = MIGRATION.indexOf(DELEGATION_OUTBOX_PG_DDL);
    const usage = MIGRATION.indexOf(DELEGATION_USAGE_PG_DDL);
    expect(inbox).toBeGreaterThanOrEqual(0);
    expect(outbox).toBeGreaterThan(inbox);
    expect(usage).toBeGreaterThan(outbox);
  });

  it('covers every table the fail-closed probes require', () => {
    // Mirrors SqlDelegationInboxStore.initialize()'s probe set plus the other
    // twins' tables — a missing table here is a guaranteed fail-closed boot.
    for (const table of [
      'delegation_inbox_orders',
      'delegation_inbox_watermarks',
      'delegation_inbox_renewals',
      'delegation_outbox_orders',
      'delegation_initiator_seqs',
      'delegation_usage_records'
    ]) {
      expect(MIGRATION).toContain(`CREATE TABLE IF NOT EXISTS ${table} `);
    }
  });
});

it('keeps the additive inbox preparation migration identical to its original owner DDL', () => {
  expect(readFileSync(resolve('migrations/0310_delegation_preparation.sql'), 'utf8')).toBe(
    DELEGATION_PREPARATION_PG_DDL
  );
});

it('creates the unpriced usage calls as the hand-built schemas do', () => {
  expect(readFileSync(resolve('migrations/0571_delegation_unpriced_calls.sql'), 'utf8')).toContain(
    DELEGATION_UNPRICED_CALLS_PG_DDL.trim()
  );
});

it('creates the early cancellations as the hand-built schemas do', () => {
  expect(
    readFileSync(resolve('migrations/0572_delegation_inbox_cancellations.sql'), 'utf8')
  ).toContain(DELEGATION_INBOX_CANCELLATIONS_PG_DDL.trim());
});
