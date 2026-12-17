import type { EngineValue, StorageEngine } from '@keeco/storage';
import { audienceOfRole, audienceRank } from '@keeco/plugins/sessions';
import { monitorCallMetadata, monitorReadKey, taskCalls, taskWaits } from './agent-performance.js';
import { decisionColumns, workflowDecisions } from './monitor-decisions.js';

type Row = Record<string, EngineValue>;

// Bind durable items to their original operations before paging. A later session
// projection must neither duplicate a dispatch nor invalidate its cursor.
export async function timelineRows(
  engine: StorageEngine,
  root: Row,
  runIds: string[],
  options: { includeUsage: boolean; limit: number },
  cursor?: { at: string; position: number }
) {
  const audience = audienceOfRole(String(root.role));
  const audiences = (['members', 'editors', 'owner'] as const)
    .filter((value) => audienceRank(value) <= audienceRank(audience))
    .map((value) => `'${value}'`)
    .join(',');
  const { rows } = await engine.query(
    `WITH admitted AS (
        SELECT id,session_id,tenant_id,created_at,updated_at,status,source_input_seq,run_role,
               CAST(? AS BIGINT) AS history_start
          FROM agent_runs WHERE id IN (${runIds.map(() => '?').join(',')})
      ), task_inputs AS (
        SELECT r.id AS run_id,i.id,i.created_at,i.kind,i.status,i.input_seq
          FROM admitted r JOIN session_inputs i ON i.session_id=r.session_id AND i.tenant_id=r.tenant_id
           AND (i.claimed_by_run=r.id OR i.adopted_by_run=r.id OR (r.run_role<>'child' AND i.input_seq=r.source_input_seq))
          WHERE i.input_seq>=?
      ), task_calls AS (${taskCalls}), workflow AS (${workflowDecisions}),
      task_events AS (
        SELECT r.id AS run_id,e.seq,e.type,e.occurred_at,e.item_id,
               CASE WHEN e.type='call.updated' THEN e.payload->>'callId' END AS call_id
          FROM session_events e
          LEFT JOIN task_inputs i ON e.type='input.accepted' AND e.item_id='input:'||i.id
          JOIN admitted r ON r.session_id=e.session_id AND r.id=CASE
            WHEN e.source_kind='run' THEN e.source_id
            WHEN e.source_kind='session' THEN COALESCE(e.cause->>'runId',e.payload->>'runId',
               e.payload->>'askedByRun',e.payload->>'parentRunId',i.run_id)
          END
          WHERE e.session_id=? AND e.audience IN (${audiences})
      ), linked AS (
        SELECT e.*,
          CASE
            WHEN c.call_id IS NOT NULL THEN 'dispatch'
            WHEN l.id IS NOT NULL THEN 'legacy'
            WHEN i.id IS NOT NULL THEN 'input'
          END AS binding, COALESCE(c.call_id,l.id,i.id) AS ref
        FROM task_events e
        LEFT JOIN task_calls c ON c.run_id=e.run_id AND c.call_id=e.call_id
          AND e.item_id='native-call:'||e.run_id||':'||e.call_id
        LEFT JOIN agent_calls l ON l.run_id=e.run_id AND l.id=e.call_id AND e.item_id='call:'||e.call_id
        LEFT JOIN task_inputs i ON e.run_id=i.run_id AND e.type='input.accepted' AND e.item_id='input:'||i.id
      ), heads AS (
        SELECT run_id,binding,ref,MAX(seq) AS seq FROM linked
          WHERE binding IS NOT NULL GROUP BY run_id,binding,ref
      ), ledger(run_id,source,ref,started_at,ended_at,kind,state,seq) AS (
        SELECT run_id,'session',CAST(seq AS TEXT),occurred_at,NULL,type,NULL,seq
          FROM linked WHERE binding IS NULL AND type<>'run.started'
        UNION ALL
        SELECT id,'run',id,created_at,CASE WHEN status IN ('succeeded','failed','canceled') THEN updated_at END,
               run_role,status,0 FROM admitted
        UNION ALL
        ${taskWaits}
        UNION ALL
        SELECT e.run_id,'event',CAST(e.event_seq AS TEXT),e.occurred_at,NULL,e.type,NULL,e.event_seq
          FROM agent_run_events e JOIN admitted r ON e.run_id=r.id
        UNION ALL
        SELECT i.run_id,'input',i.id,i.created_at,NULL,i.kind,i.status,i.input_seq FROM task_inputs i
        UNION ALL
        SELECT i.run_id,'received',i.input_id,i.created_at,i.accepted_at,'input',NULL,i.input_seq
          FROM agent_run_inputs i JOIN admitted r ON r.id=i.run_id
        UNION ALL
        SELECT i.run_id,'processed',i.input_id,i.processed_at,NULL,'input','processed',i.input_seq
          FROM agent_run_inputs i JOIN admitted r ON r.id=i.run_id WHERE i.processed_at IS NOT NULL
        UNION ALL
        SELECT c.run_id,'dispatch',c.call_id,c.intent_recorded_at,c.receipt_recorded_at,
               CASE WHEN c.provider_or_tool='bridge-settlement' THEN 'settlement' ELSE c.kind END,
               COALESCE(c.receipt_outcome,c.dispatch_state),0
          FROM task_calls c
        UNION ALL
        SELECT c.run_id,'legacy',c.id,c.created_at,
               CASE WHEN c.status IN ('succeeded','failed','canceled','unknown') THEN c.updated_at END,
               c.kind,c.status,0
          FROM agent_calls c JOIN admitted r ON c.run_id=r.id
        UNION ALL
        SELECT run_id,'decision',id,created_at,NULL,'workflow.intent',NULL,0 FROM workflow
          WHERE outcome<>'adopted'
        UNION ALL
        SELECT a.run_id,'attempt',a.id,a.dispatched_at,a.settled_at,c.kind,a.status,
               ROW_NUMBER() OVER (PARTITION BY a.run_id,a.call_id ORDER BY a.dispatched_at,a.id)
          FROM agent_attempts a JOIN admitted r ON a.run_id=r.id
          JOIN agent_calls c ON c.id=a.call_id AND c.run_id=a.run_id
        UNION ALL
        SELECT k.run_id,'checkpoint',k.id,k.created_at,NULL,'checkpoint.saved',NULL,k.generation
          FROM agent_checkpoints k JOIN admitted r ON r.id=k.run_id
        UNION ALL
        SELECT t.run_id,'timing',t.id,t.started_at,NULL,t.phase,NULL,0
          FROM monitor_run_timings t JOIN admitted r ON t.run_id=r.id
      ), ordered AS (
        SELECT ledger.*,ROW_NUMBER() OVER (
          PARTITION BY started_at ORDER BY
            CASE source WHEN 'input' THEN 0 WHEN 'run' THEN 1 WHEN 'queue' THEN 2 WHEN 'event' THEN 3 ELSE 4 END,
            run_id,source,seq,ref
        ) AS position_in_time FROM ledger
        ${cursor ? 'WHERE started_at>=?' : ''}
      ), page AS (
        SELECT * FROM ordered
        ${cursor ? 'WHERE started_at>? OR position_in_time>=?' : ''}
        ORDER BY started_at,position_in_time LIMIT ?
      ), reads AS (
        SELECT c.run_id,c.call_id,ROW_NUMBER() OVER (
          PARTITION BY c.run_id,${monitorReadKey} ORDER BY c.intent_recorded_at,c.call_id
        ) AS occurrence
        FROM agent_call_correlations c WHERE c.kind='tool'
          AND c.run_id IN (SELECT run_id FROM page WHERE source='dispatch' AND kind='tool')
      )
      SELECT p.*,CAST(p.started_at AS TEXT) AS cursor_at,
        ${monitorCallMetadata(options.includeUsage)},
        ${decisionColumns},
        w.outcome AS workflow_decision, w.provider AS workflow_provider,
        c.dispatch_state,reads.occurrence,legacy.capability_id,attempt.call_id AS legacy_call,
        t.elapsed_ms,t.error_code,t.strategy_version,e.seq AS session_seq,
        CASE WHEN e.type IN ('agent.message.committed','agent.message.interrupted','plugin.delivery','application.delivery')
             THEN e.payload->>'callId' END AS reply_call,
        CASE WHEN v.type IN ('call.failed','run.failed') THEN v.payload->>'code'
             WHEN e.type='run.settled' THEN e.payload->'failure'->>'code' END AS failure_code,
        CASE WHEN v.type='run.rewound' THEN k.id END AS checkpoint_id,
        approval.call_id AS approval_call,
        CASE WHEN c.kind='tool' THEN c.receipt->'result'->'error'->'info'->>'code' END AS tool_code,
        CASE WHEN e.type='context.compaction' THEN e.payload->'compaction'->>'phase' END AS compact_phase,
        CASE WHEN e.type='context.compaction' THEN e.payload->'compaction'->>'outcome' END AS compact_outcome,
        CASE WHEN e.type='context.compaction' THEN e.payload->'compaction'->>'sourceBytes' END AS source_bytes,
        CASE WHEN e.type='context.compaction' THEN e.payload->'compaction'->>'resultBytes' END AS result_bytes
      FROM page p
      LEFT JOIN agent_call_correlations c ON p.source='dispatch' AND c.run_id=p.run_id AND c.call_id=p.ref
      LEFT JOIN reads ON reads.run_id=c.run_id AND reads.call_id=c.call_id
      LEFT JOIN workflow w ON w.run_id=p.run_id AND w.id=p.ref
        AND ((p.source='legacy' AND w.outcome='adopted') OR p.source='decision')
      LEFT JOIN agent_calls legacy ON p.source='legacy' AND legacy.run_id=p.run_id AND legacy.id=p.ref
      LEFT JOIN agent_attempts attempt ON p.source='attempt' AND attempt.run_id=p.run_id AND attempt.id=p.ref
      LEFT JOIN monitor_run_timings t ON p.source='timing' AND t.run_id=p.run_id AND t.id=p.ref
      LEFT JOIN task_calls approval ON p.source='approval' AND approval.run_id=p.run_id
        AND approval.kind='tool' AND approval.call_id='tool:'||p.ref
      LEFT JOIN heads h ON h.run_id=p.run_id AND h.binding=p.source AND h.ref=p.ref
      LEFT JOIN session_events e ON e.session_id=? AND e.seq=CASE WHEN p.source='session' THEN p.seq ELSE h.seq END
      LEFT JOIN agent_run_events v ON p.source='event' AND v.run_id=p.run_id AND v.event_seq=p.seq
      LEFT JOIN agent_checkpoints k ON v.type='run.rewound' AND k.run_id=v.run_id AND k.id=v.payload->>'checkpointId'
      ORDER BY p.started_at,p.position_in_time`,
    [
      Number(root.history_start),
      ...runIds,
      Number(root.history_start),
      String(root.session_id),
      ...(cursor ? [cursor.at, cursor.at, cursor.position] : []),
      options.limit + (cursor ? 2 : 1),
      String(root.session_id)
    ]
  );
  return rows;
}
