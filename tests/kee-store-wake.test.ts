import { describe, expect, it, vi } from 'vitest';
import { KeeStore } from '../apps/api/src/kee/store.js';

describe('KeeStore inbox wake subscription', () => {
  it('only wakes for commits that can change the Kee inbox', () => {
    let listener: ((statements: readonly { sql: string }[]) => void) | undefined;
    const unsubscribe = vi.fn(() => {
      listener = undefined;
    });
    const db = {
      onCommit: vi.fn((callback: (statements: readonly { sql: string }[]) => void) => {
        listener = callback;
        return unsubscribe;
      })
    };
    const wake = vi.fn();
    const store = new KeeStore(db as never, {} as never, false);

    const stop = store.onInboxChange(wake);
    listener!([{ sql: 'INSERT INTO unrelated_table(id) VALUES(?)' }]);
    expect(wake).not.toHaveBeenCalled();
    for (const sql of [
      'INSERT INTO kee_inbox(event_id) VALUES(?)',
      'INSERT INTO kee_review_wake(owner_id) VALUES(?)',
      'DELETE FROM kee_home_sources WHERE owner_id=?',
      'INSERT INTO session_events(event_id) VALUES(?)',
      'UPDATE highlights SET facts=? WHERE id=?',
      "INSERT INTO highlight_ops(op) VALUES('restore')"
    ]) {
      listener!([{ sql }]);
    }
    expect(wake).toHaveBeenCalledTimes(6);

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
