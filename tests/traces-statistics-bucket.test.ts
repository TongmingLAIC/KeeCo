import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(
  new URL('../migrations/0870_request_trace_columns.sql', import.meta.url),
  'utf8'
);

describe('request trace hour bucket migration', () => {
  it('evaluates HH24 for both live and archived trace rows', () => {
    const hourlyFormat = "to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24')";

    expect(migration.split(hourlyFormat)).toHaveLength(3);
    expect(migration).not.toContain('"-HH24"');
  });
});
