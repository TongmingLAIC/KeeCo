/**
 * `session_inputs.queue_position` carries two facts the Run store must read
 * the same way the scheduler does.
 *
 * Dispatch order: a message the user sent now (negative position) first, then
 * assigned positions, then the input sequence. The scheduler claims in this
 * order, so admission finds the messages still ahead of one being submitted by
 * the same rule. Sorting by input_seq alone refuses a message that was moved
 * ahead of an earlier one, and the scheduler would pick it again on every retry.
 *
 * A held queue: stopping a session holds its queue (`dispatch_paused`). A
 * message the user then sent now leaves the held queue on its own, so its Run
 * is admitted and authorized while every other message stays refused. The
 * release covers that whole task: the child Runs delegated from it and the
 * answer that continues its question carry it too. The negative position is
 * the durable release; it cannot change once a Run has claimed the message,
 * and a later stop still ends the Run through its stop epoch.
 *
 * These expressions read the same on PostgreSQL and SQLite.
 */

const position = (alias: string) => `COALESCE(${alias}.queue_position, 0)`;

/** SQL boolean: the queue dispatches `earlier` before `later` (both row aliases). */
export function dispatchedEarlierSql(earlier: string, later: string): string {
  // Every comparison is parenthesized: chained comparisons associate left.
  const sentNow = (alias: string) => `(${position(alias)} < 0)`;
  const unplaced = (alias: string) => `(${alias}.queue_position IS NULL)`;
  return `(
    ${sentNow(earlier)} > ${sentNow(later)}
    OR (${sentNow(earlier)} = ${sentNow(later)} AND (
      ${unplaced(earlier)} < ${unplaced(later)}
      OR (${unplaced(earlier)} = ${unplaced(later)} AND (
        ${position(earlier)} < ${position(later)}
        OR (${position(earlier)} = ${position(later)} AND ${earlier}.input_seq < ${later}.input_seq)
      ))
    ))
  )`;
}

/**
 * SQL boolean: the session input addressed by `match` is a message the user
 * sent now, and it belongs to the session row aliased `session` (table
 * `sessions`). `match` is a comparison of `i.id` to one bound value.
 */
export function sentNowInputSql(session: string, match: string): string {
  return `EXISTS (SELECT 1 FROM session_inputs i
    WHERE ${match} AND i.session_id = ${session}.id AND i.tenant_id = ${session}.tenant_id
      AND i.queue_position < 0)`;
}

/**
 * SQL boolean: the Run whose id is the bound value `run` is released from the
 * held queue of the session row aliased `session`. A mainline Run is released
 * by the message it claimed; a child Run by the mainline Run it descends from,
 * through `parent_run_id`. UNION keeps a malformed parent cycle finite.
 */
export function releasedRunSql(session: string, run: string): string {
  return `EXISTS (
    WITH RECURSIVE lineage(id, parent_run_id, idempotency_key) AS (
      SELECT r.id, r.parent_run_id, r.idempotency_key FROM agent_runs r
        WHERE r.id = ${run} AND r.session_id = ${session}.id AND r.tenant_id = ${session}.tenant_id
      UNION
      SELECT p.id, p.parent_run_id, p.idempotency_key FROM agent_runs p
        JOIN lineage l ON p.id = l.parent_run_id WHERE p.session_id = ${session}.id
    )
    SELECT 1 FROM lineage l JOIN session_inputs i
      ON i.id = substr(l.idempotency_key, length('session-input:') + 1)
        AND i.session_id = ${session}.id AND i.tenant_id = ${session}.tenant_id
    WHERE l.idempotency_key LIKE 'session-input:%' AND i.queue_position < 0)`;
}
