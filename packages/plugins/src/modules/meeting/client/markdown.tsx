import type { MeetingLiveDraft, MeetingPoint, SessionMeeting } from '@keeco/contracts';
import { meetingCaptureIssueLabel } from '@keeco/contracts';
import { meetingDetailSections, meetingTopicGroups } from './digest';

export function meetingMarkdown(
  draft: MeetingLiveDraft & Partial<Pick<SessionMeeting, 'revisions' | 'audioSegments' | 'marks'>>
): string {
  const core: [string, MeetingPoint[]][] = [
    ['核心内容', draft.digest?.overview ?? []],
    ['已定事项', draft.digest?.decisions ?? []],
    ['下一步', draft.digest?.actions ?? []],
    ['待确认', draft.digest?.questions ?? []]
  ];
  const details: [string, MeetingPoint[]][] = [
    [
      '讨论重点',
      (draft.digest?.notes ?? []).filter(
        (point) => !draft.digest?.overview.some((item) => item.text === point.text)
      )
    ],
    ['需求', draft.digest?.requirements ?? []],
    ['问题', draft.digest?.issues ?? []],
    ['风险', draft.digest?.risks ?? []]
  ];
  function line(point: MeetingPoint, label = '') {
    return `- ${label ? `${label}：` : ''}${point.text}${'owner' in point ? `（负责人：${point.owner}；期限：${'due' in point ? point.due : '待确认'}）` : ''} [转写 ${point.sources.join(', ')}]`;
  }
  return [
    '# 会议笔记与纪要',
    `AI ${draft.finalized ? '最终草案' : '阶段草案'} · 第 ${draft.revision} 版 · 已整理 ${draft.processedThrough}/${draft.sources.length} 段。请核对原始转写。`,
    ...(draft.captureIssues?.length
      ? [
          '\n## 采集中断',
          '以下为采集端报告；已整理全部保存的转写不代表会议信息完整。',
          ...draft.captureIssues.map(
            (issue) =>
              `- ${Math.floor(issue.atMs / 1000)}s：${meetingCaptureIssueLabel(issue.reason)}`
          )
        ]
      : []),
    ...core
      .filter(([, points]) => points.length)
      .flatMap(([title, points]) => [
        `\n## ${title}`,
        ...points.map((point) => line(point, point.topic))
      ]),
    ...meetingTopicGroups(draft.digest, meetingDetailSections).flatMap(({ title, items }) => [
      `\n## ${title}`,
      ...items.map(({ point, label }) => line(point, label))
    ]),
    ...details
      .map(([title, points]): [string, MeetingPoint[]] => [
        title,
        points.filter((point) => !point.topic)
      ])
      .filter(([, points]) => points.length)
      .flatMap(([title, points]) => [`\n## ${title}`, ...points.map((point) => line(point))]),
    ...(draft.marks?.length
      ? [
          '\n## 记下的时刻',
          ...draft.marks.map(
            (mark) => `- ${Math.floor(mark.elapsedMs / 1000)}s · 转写第 ${mark.position} 句附近`
          )
        ]
      : []),
    '\n## 原始转写',
    '时间为转写接收时间，不代表精确发言时间；转写内容请结合原始录音核对。',
    ...draft.sources.map(
      (source) =>
        `[${source.position}] ${Math.floor(source.elapsedMs / 1000)}s ${source.speaker === 'me' ? '我：' : source.speaker === 'others' ? '对方：' : ''}${source.text}`
    ),
    ...(draft.audioSegments?.length
      ? [
          '\n## 录音索引',
          '片段时间用于查找附近录音，不代表逐句精确对齐。附件仍受原会话授权约束。',
          ...draft.audioSegments.map(
            (segment) =>
              `- ${segment.startMs / 1000}–${segment.endMs / 1000}s · 附件 ${segment.attachmentId} · 采集 ${segment.captureId}${segment.complete ? '' : ' · 末尾可能缺失'}`
          )
        ]
      : []),
    ...(draft.revisions?.length
      ? [
          '\n## 整理记录',
          ...draft.revisions.flatMap((entry) => [
            `\n### 第 ${entry.revision} 版${entry.final ? ' · 最终草案' : ''}`,
            `${entry.at} · 模型 ${entry.modelId} · 调用 ${entry.callId} · 转写 1–${entry.through} · 采集中断 ${entry.captureIssues.length} 次`,
            ...Object.entries(entry.digest).flatMap(([section, points]) =>
              (points ?? []).map(
                (point) =>
                  `- ${section}: ${point.text}${'owner' in point ? `（负责人：${point.owner}；期限：${'due' in point ? point.due : '待确认'}）` : ''} [转写 ${point.sources.join(', ')}]`
              )
            )
          ])
        ]
      : [])
  ].join('\n');
}
