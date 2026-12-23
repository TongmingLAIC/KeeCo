import {
  DEFAULT_MEETING_LIVE,
  MEETING_WHISPER_POLICY,
  meetingTopicTrail,
  meetingWhisperKindLabel,
  type MeetingWhisperKind,
  type SessionMeeting
} from '@keeco/contracts';

export interface CompanionEntry {
  id: string;
  at: string;
  /** Present on a remark; absent on an answer to the person's own question. */
  kind?: MeetingWhisperKind;
  label?: string;
  question?: string;
  text: string;
}

/** Everything the companion shows, as plain data: the floating window receives it over a channel. */
export interface CompanionModel {
  meetingId: string;
  phase: 'listening' | 'paused' | 'ended';
  elapsedMs: number;
  quiet: boolean;
  topic: string;
  trail: { topic: string; summary: string; startMs: number; current: boolean }[];
  entries: CompanionEntry[];
  markedMs?: number;
  /** Share of this meeting's remark allowance still unspent; absent while remarks are off. */
  allowance?: number;
  asking: boolean;
  askError: string;
  recap: {
    organized: boolean;
    decisions: string[];
    actions: { index: number; text: string; owner: string; due: string }[];
    questions: string[];
    requirements: string[];
    issues: string[];
    risks: string[];
  };
}

export interface CompanionIntents {
  setQuiet(quiet: boolean): void;
  muteKind(kind: MeetingWhisperKind): void;
  mark(): void;
  ask(question: string): void;
  end(): void;
  openRecord(): void;
}

export function companionModel(input: {
  record: SessionMeeting;
  recording: boolean;
  elapsedMs: number;
  asking: boolean;
  askError: string;
}): CompanionModel {
  const { record } = input;
  const live = record.live ?? DEFAULT_MEETING_LIVE;
  const trail = meetingTopicTrail(record);
  const entries: CompanionEntry[] = [
    ...(record.whispers ?? []).map((whisper) => ({
      id: whisper.id,
      at: whisper.at,
      kind: whisper.kind,
      label: meetingWhisperKindLabel(whisper.kind),
      text: whisper.text
    })),
    ...(record.answers ?? []).map((answer) => ({
      id: answer.id,
      at: answer.at,
      question: answer.question,
      text: answer.text
    }))
  ]
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-30);
  const digest = record.digest;
  return {
    meetingId: record.id,
    phase: record.status === 'ended' ? 'ended' : input.recording ? 'listening' : 'paused',
    elapsedMs: input.elapsedMs,
    quiet: live.level === 'off',
    topic: trail.findLast((entry) => entry.current)?.topic ?? '',
    trail,
    entries,
    markedMs: record.marks?.at(-1)?.elapsedMs,
    ...(live.level === 'off'
      ? {}
      : {
          allowance: Math.max(
            0,
            1 - (record.whisperUsage?.tokens ?? 0) / MEETING_WHISPER_POLICY[live.level].tokens
          )
        }),
    asking: input.asking,
    askError: input.askError,
    recap: {
      organized: record.finalized && !!digest,
      decisions: (digest?.decisions ?? []).map((point) => point.text),
      actions: (digest?.actions ?? []).map((point, index) => ({
        index,
        text: point.text,
        owner: point.owner,
        due: point.due
      })),
      questions: (digest?.questions ?? []).map((point) => point.text),
      requirements: (digest?.requirements ?? []).map((point) => point.text),
      issues: (digest?.issues ?? []).map((point) => point.text),
      risks: (digest?.risks ?? []).map((point) => point.text)
    }
  };
}

export function companionAllowanceLabel(model: CompanionModel): string {
  if (model.allowance === undefined) return '已安静，不消耗回应额度';
  if (model.allowance <= 0) return '本场回应额度已用完';
  if (model.allowance < 0.2) return '本场余量不多';
  if (model.allowance < 0.5) return '本场余量过半';
  return '本场余量充足';
}
