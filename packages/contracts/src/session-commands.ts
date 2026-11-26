import type { AssetText } from './asset-localization.js';
import { z } from 'zod';
/** Serializable command contributions; UI effects never confer resource authority. */
export type SessionCommandAction =
  | { type: 'task-mode'; mode: 'ask' | 'plan' | 'execute' }
  | { type: 'goal' }
  | { type: 'compact' }
  | { type: 'permission' };

export interface SessionCommandDefinition {
  id: string;
  command: string;
  name: AssetText;
  i18n?: import('./asset-localization.js').AssetI18n | undefined;
  description: AssetText;
  plugin: string;
  icon?: string;
  version: string;
  action: SessionCommandAction;
}

const GOAL_CONTROLS = ['pause', 'resume', 'clear'] as const;
export type SessionGoalControl = (typeof GOAL_CONTROLS)[number];

/** An assistant's proposal for how the top level should carry a task; the
 * person decides, and it grants no capability, permission or resource. */
export const sessionTaskHandoffSchema = z.strictObject({
  mode: z.enum(['plan', 'execute', 'goal']),
  task: z.string().trim().min(1).max(4000),
  reason: z.string().trim().min(1).max(2000).optional()
});
export type SessionTaskHandoff = z.infer<typeof sessionTaskHandoffSchema>;

/** What the top level carried on a person's behalf from an assistant's proposal. */
export const sessionTaskHandoffReferenceSchema = z.strictObject({
  runId: z.string().min(1),
  inputSeq: z.number().int().positive(),
  mode: sessionTaskHandoffSchema.shape.mode,
  reason: z.string().min(1).max(2000).optional()
});
export type SessionTaskHandoffReference = z.infer<typeof sessionTaskHandoffReferenceSchema>;

/** A leading `/command` resolved against the caller's enabled session commands. */
export type LeadingSessionCommand =
  | { type: 'task-mode'; mode: 'ask' | 'plan' | 'execute'; argument: string }
  /** A control verb only when it is the whole argument; other text is the objective. */
  | { type: 'goal'; control: SessionGoalControl | null; argument: string }
  | { type: 'local'; command: string; argument: string };

/** The command name must end at whitespace or at the end of the text, so a
 * path or `/plan做X` stays prose. An unknown or disabled name is not a command. */
export function parseLeadingSessionCommand(
  text: string,
  commands: readonly Pick<SessionCommandDefinition, 'id' | 'command' | 'action'>[]
): LeadingSessionCommand | null {
  const body = text.trimStart();
  const token = /^\/[\p{L}\p{N}_.-]+(?=\s|$)/u.exec(body)?.[0];
  const command = token && commands.find((entry) => entry.command === token);
  if (!token || !command) return null;
  const argument = body.slice(token.length).trim();
  if (command.action.type === 'task-mode')
    return { type: 'task-mode', mode: command.action.mode, argument };
  if (command.action.type === 'goal')
    return {
      type: 'goal',
      control: GOAL_CONTROLS.find((verb) => verb === argument) ?? null,
      argument
    };
  return { type: 'local', command: command.id, argument };
}
