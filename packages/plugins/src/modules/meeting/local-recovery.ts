import type { StorageEngine } from '@keeco/storage/driver';
import type { SessionMeeting } from '@keeco/contracts';

/**
 * A personal host is the only writer of its meetings, so at start nothing it
 * recorded is still running: open calls, recordings and analyses are interrupted.
 */
export async function interruptLocalMeetings(engine: StorageEngine): Promise<void> {
  await engine.query(
    "UPDATE session_meeting_calls SET status='interrupted', finished_at=? WHERE status='running'",
    [new Date().toISOString()]
  );
  for (const row of (await engine.query('SELECT session_id,body FROM session_meetings', [])).rows) {
    const record = JSON.parse(String(row['body'])) as SessionMeeting;
    if (
      !['recording', 'paused'].includes(record.status) &&
      !(record.analysis === 'running' && !record.task)
    )
      continue;
    if (record.status === 'recording' || record.status === 'paused') record.status = 'interrupted';
    if (record.analysis === 'running' && !record.task) {
      record.analysis = 'failed';
      record.error = '上次整理被中断，可以重新整理。';
    }
    await engine.query('UPDATE session_meetings SET body=? WHERE session_id=?', [
      JSON.stringify(record),
      String(row['session_id'])
    ]);
  }
}
