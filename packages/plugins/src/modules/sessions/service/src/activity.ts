import {
  projectFileActivity,
  externalSessionActivityAction,
  sessionActivitySchema,
  SESSION_PLUGIN_LIFECYCLE_EVENT,
  type SessionActivity,
  type SessionItemView,
  type ReadRecordedToolActivity
} from '@keeco/contracts';
import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { activityText as text } from './activity-text.js';
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
function decode(value: unknown): unknown {
  for (let n = 0; n < 3 && typeof value === 'string'; n++) {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
  }
  return value;
}
/** The command a command call ran: one script, or an argv joined with spaces. */
function commandLine(value: unknown): string | undefined {
  if (Array.isArray(value))
    return value.every((part) => typeof part === 'string') ? value.join(' ') : undefined;
  return typeof value === 'string' ? value : undefined;
}
function activityArguments(
  identity: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (identity !== 'device.downloads.start') return args;
  // Download paths can carry private identifiers. Only the phone reviews the full address.
  const download = mobileDeviceActions['downloads.start'].safeParse(args);
  return download.success ? { url: new URL(download.data.url).origin } : {};
}

/** Calls recorded before a tool declared its own activity. Never add an id here: a tool
 * states its `activity` where it is defined, and that is recorded on each of its calls. */
const recordedActivities: Readonly<Record<string, SessionActivity['action']>> = {
  'model.generate': 'generate',
  'memory.read': 'memoryRead',
  'memory.write': 'memoryWrite',
  'text.normalize': 'normalize',
  'session.question': 'ask',
  'session.delegate': 'delegate',
  'session.delegations': 'delegations',
  'session.resource.read': 'resourceRead',
  'session.resource.link': 'resourceLink',
  'session.surface.publish': 'surface',
  'knowledge.retrieve': 'knowledge',
  'skill.read': 'skillRead',
  'web.search': 'search',
  'web.fetch': 'webRead',
  'project.files.write': 'fileWrite',
  'project.files.edit': 'fileWrite',
  'project.files.remove': 'fileWrite',
  'project.files.remove_node': 'fileWrite',
  'project.process.run': 'command',
  'project.shell.run': 'command',
  'files.scan': 'fileFind',
  'files.read': 'fileRead',
  read_file: 'fileRead',
  'files.write': 'fileWrite',
  write_file: 'fileWrite',
  apply_patch: 'fileWrite',
  exec_command: 'command',
  'shell.execute': 'command'
};
/** Derive portable, locale-neutral activity facts from the authorized call snapshot.
 * Do not parse arbitrary shell programs with regex or infer success from output prose.
 * Both live snapshots and old history pass through this same server-side adapter. */
export function deriveSessionActivity(
  value: unknown,
  readActivity?: ReadRecordedToolActivity
): SessionActivity {
  const p = object(value) ?? {};
  const receipt = object(decode(p.receipt ?? p.detail)) ?? {};
  const envelope = object(decode(receipt.parameters)) ?? {};
  const identity = text(envelope.operation ?? p.tool ?? p.title, 500) ?? 'unknown';
  const args = activityArguments(
    p.tool === 'device.downloads.start' ? p.tool : identity,
    object(decode(envelope.operation ? envelope.arguments : envelope)) ?? {}
  );
  const title = text(p.title, 200);
  const output = decode(receipt.output);
  // Only actual settled success may produce a result summary. Never interpret free text as status.
  const succeeded = ['succeeded', 'completed', 'ok'].includes(String(p.status));
  const fields = object(output);
  const skill = p.lastEventType === 'skill.applied' || receipt.adoption === 'prompt_context';
  const plugin =
    p.lastEventType === 'plugin.applied' ||
    p.lastEventType === SESSION_PLUGIN_LIFECYCLE_EVENT ||
    receipt.adoption === 'execution_binding';
  const externalKind =
    p.externalActivity && typeof p.tool === 'string' ? p.tool.split('.').at(-1) : undefined;
  // The owner's declaration, recorded with the call, decides. Only a call made before tools
  // declared their activity falls back to what its id was known to do at the time.
  const declared = sessionActivitySchema.shape.action.safeParse(p['toolActivity']);
  const ownedActivity =
    !skill && !plugin && !p.externalActivity
      ? readActivity?.({
          tool: p.tool,
          operation: envelope.operation,
          output,
          succeeded,
          declared: declared.data
        })
      : undefined;
  const display = sessionActivitySchema.shape.toolDisplay.safeParse(
    p.toolDisplay ?? ownedActivity?.toolDisplay
  );
  const outcome =
    succeeded && !skill && !plugin && !p.externalActivity
      ? sessionActivitySchema.shape.outcome.safeParse(p.toolOutcome ?? ownedActivity?.outcome).data
      : undefined;
  const action = skill
    ? 'skillLoad'
    : plugin
      ? 'pluginLoad'
      : (ownedActivity?.action ??
        declared.data ??
        projectFileActivity(identity) ??
        recordedActivities[identity] ??
        externalSessionActivityAction(
          externalKind ??
            (identity.startsWith('external.codex.') ? identity.split('.').at(-1) : undefined)
        ) ??
        'tool');
  const fileActivity = action === 'fileRead' || action === 'fileFind';
  const name = skill
    ? text(receipt.name ?? receipt.skillName, 200)
    : plugin
      ? text(receipt.name ?? receipt.pluginName ?? receipt.pluginId, 200)
      : title && title !== identity
        ? title
        : undefined;
  const description = skill || plugin ? text(receipt.description, 500) : undefined;
  const snapshot = sessionActivitySchema.shape.skillSnapshot.safeParse(receipt.snapshot);
  const named = text(
    args.path ??
      (action === 'fileFind' ? args.prefix : undefined) ??
      args.filePath ??
      args.file_path ??
      args.url ??
      args.resourceId ??
      args.skillId ??
      (action === 'normalize' ? args.text : undefined)
  );
  // As much of the command as the row shows before this activity arrives.
  const command =
    action === 'command'
      ? text(commandLine(args.command) ?? commandLine(args.script), 110)
      : undefined;
  const query = text(args.query ?? args.pattern, 200);
  const ownedTarget = text(ownedActivity?.target);
  const target = skill || plugin ? undefined : (ownedTarget ?? named ?? command);
  const targetId = ownedTarget ? ownedActivity?.targetId : undefined;
  const result =
    succeeded && action !== 'generate' && !fileActivity
      ? text(typeof output === 'string' ? output : fields?.text)
      : undefined;
  return {
    version: 1,
    action,
    identity,
    source: skill ? 'skill' : plugin ? 'plugin' : 'call',
    ...(name ? { name } : {}),
    ...(!skill && !plugin && display.data ? { toolDisplay: display.data } : {}),
    ...(description ? { description } : {}),
    ...(skill && snapshot.success && snapshot.data ? { skillSnapshot: snapshot.data } : {}),
    ...(target ? { target } : {}),
    ...(target && targetId ? { targetId } : {}),
    ...(query ? { query } : {}),
    ...(outcome ? { outcome } : {}),
    ...(result ? { result } : {})
  };
}
export function withSessionActivity(
  item: SessionItemView,
  readActivity?: ReadRecordedToolActivity
): SessionItemView {
  if (item.kind !== 'call') return item;
  return {
    ...item,
    payload: {
      ...object(item.payload),
      activity: deriveSessionActivity(item.payload, readActivity)
    }
  };
}
