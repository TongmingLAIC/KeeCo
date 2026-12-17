import type { PersonalMemoryEntry } from '@keeco/contracts';

export const collaborationMethods = {
  draft: ['直接起草', 'Draft directly'],
  discuss: ['一起推敲', 'Work through it together'],
  recommend: ['给出判断', 'Recommend an option'],
  guide: ['引导思考', 'Guide my thinking'],
  review: ['检查现稿', 'Review my draft'],
  follow: ['持续跟进', 'Follow up'],
  custom: ['自定义', 'Custom']
} as const;
export type CollaborationMethod = keyof typeof collaborationMethods;

/** The saved header is localized. Only a personal preference can supply a default. */
export function parseCollaborationPreference(entry: Pick<PersonalMemoryEntry, 'kind' | 'text'>) {
  if (entry.kind !== 'preference') return;
  const [, scene, label, details] =
    /^KeeBot · (.{1,160}) · (.+)\n\n([\s\S]+)$/.exec(entry.text) ?? [];
  if (!scene?.trim() || scene !== scene.trim() || !details?.trim() || details !== details.trim())
    return;
  const method = (Object.keys(collaborationMethods) as CollaborationMethod[]).find((key) =>
    collaborationMethods[key].some((name) => name === label)
  );
  if (method) return { scene, method, label, details };
}
