import { methodRequest, semanticMatcher } from './semantic.js';
import {
  catalogMethods,
  type WorkMethod,
  type MethodPreference,
  type OfficeSignal
} from './catalog.js';
import { currentTask, normalize, sceneScore, skipsWorkMethods } from '../../memory/work-methods.js';
export { currentTask, normalize, sceneScore, skipsWorkMethods } from '../../memory/work-methods.js';

export const matchReasons = ['named', 'scene', 'semantic', 'office', 'continued'] as const;
export function collaborationSceneScore(query: string) {
  const match = semanticMatcher(query);
  return (scene: string) => {
    const literal = sceneScore(scene, query);
    if (literal) return literal;
    const affinity = match({ name: '', steps: '', scenes: [scene] });
    // Inferred preferences yield to any literal match, and ties abstain.
    return affinity >= 0.68 ? 0.5 : 0;
  };
}

export type MatchReason = (typeof matchReasons)[number];
export interface MethodMatch<T> {
  method: T;
  reason: MatchReason;
  preferred: boolean;
  score: number;
}
type Candidate = WorkMethod & {
  team?: boolean;
  id?: string;
  version?: string;
  format?: string;
  comparison?: boolean;
};
export interface MethodSignals<T> {
  preferences?: readonly MethodPreference[];
  office?: readonly OfficeSignal[];
  previouslySelected?: (method: T) => boolean;
  feedback?: 'positive' | 'negative' | undefined;
}
const aliases = [...catalogMethods(), ...catalogMethods('en')];
function names(method: Candidate) {
  return method.id
    ? [method, ...aliases.filter((m) => m.id === method.id && m.version === method.version)]
    : [method];
}
function nameScore(method: Candidate, query: string) {
  return Math.max(0, ...names(method).map((m) => sceneScore(m.name, query)));
}

export function matchWorkMethods<T extends Candidate>(
  candidates: readonly T[],
  prompt: string,
  signals: MethodSignals<T> = {}
): MethodMatch<T>[] {
  const query = currentTask(methodRequest(prompt));
  if (skipsWorkMethods(query)) return [];
  const negatives =
    /(?:(?<!要)不要|不用|无需|别|不必|忽略|禁用|跳过|不再沿用|不再用|do not |don't |skip |without |ignore )[^，。！？,;.!?]{1,96}/g;
  const excluded = query.match(negatives)?.join(' ') ?? '';
  const positive = query.replace(negatives, '');
  const restriction = /(?:只|仅)(?:采|使|套)?用|only use|use only/.test(positive);
  const team = /(?:团队|企业|组织)(?:工作)?方法|(?:team|organization|enterprise) methods?/;
  const personal = /(?:个人|我的)(?:工作)?方法|(?:personal|my) methods?/;
  const specialist = /专业(?:工作)?方法|specialist methods?/;
  const byGroup =
    restriction && [team, personal, specialist].some((pattern) => pattern.test(positive));
  const only =
    restriction &&
    (byGroup || candidates.some((m) => nameScore(m, positive)) || /方法|methods?\b/.test(positive));
  const writingAboutCode =
    /^(?:请|帮我|请帮我)?(?:翻译|转述|改写|润色|写.{0,6}(?:通知|邮件|周报|简报))|^(?:请|帮我|请帮我)?(?:把|将).{1,96}(?:译成|翻成)|^(?:please )?(?:translate|paraphrase|proofread)\b/.test(
      positive
    );
  const allowed = candidates.filter((method) => {
    if (writingAboutCode && method.id?.startsWith('coding.')) return false;
    if (
      byGroup &&
      !(method.team ? team : method.professional ? specialist : personal).test(positive)
    )
      return false;
    if (method.team && team.test(excluded)) return false;
    if (!method.team && !method.id && personal.test(excluded)) return false;
    if (method.professional && specialist.test(excluded)) return false;
    return (
      !nameScore(method, excluded) &&
      !names(method).some((m) => m.scenes.some((s) => sceneScore(s, excluded)))
    );
  });
  const semantic = semanticMatcher(positive);
  const office = signals.office ?? [];
  const comparison =
    office.some((s) => s.comparisonRole === 'source') &&
    office.some((s) => s.comparisonRole === 'target');
  const continuation =
    /^(?:沿用|继续用|继续使用|还用|依然用|还是按|按)(?:刚才|刚刚|上轮|上次|之前|原来|同样)?的?(?:工作)?(?:方法|做法|方式)|^(?:keep using|use) the same methods?\b/.test(
      positive
    );
  const correcting =
    /换个方法|换一种|换个思路|不要沿用(?:刚才|之前|上轮|原来)的?(?:工作)?方法|这个方法不合适|别再这样|try another (?:approach|method)|different approach/.test(
      query
    );
  const changedTopic = /新话题|新任务|另一个|换个话题|重新开始|new (?:topic|task)|start over/.test(
    query
  );
  const candidatesByScore: MethodMatch<T>[] = [];
  for (const method of allowed) {
    const named = nameScore(method, positive);
    const previous = !changedTopic && !!signals.previouslySelected?.(method);
    const rejected = previous && signals.feedback === 'negative';
    const preference =
      signals.preferences?.filter((p) => p.id === method.id && p.version === method.version) ?? [];
    if (
      !named &&
      (preference.some((p) => p.preference === 'avoid') ||
        (previous && correcting) ||
        (rejected && !method.id))
    )
      continue;
    const preferred =
      preference.some((p) => p.preference === 'prefer') ||
      (previous && signals.feedback === 'positive');
    const scene = Math.max(
      0,
      ...names(method).flatMap((m) => m.scenes.map((s) => sceneScore(s, positive)))
    );
    const current = office.filter((s) => s.format === method.format);
    const cross = comparison && method.comparison;
    const similarity = semantic(method);
    let reason: MatchReason, score: number;
    if (named) {
      reason = 'named';
      score = 1000 + named;
    } else if (only && !byGroup) continue;
    else if (method.format && office.length && !current.length) continue;
    else if (current.length || cross) {
      reason = 'office';
      score = cross
        ? 420
        : 360 +
          (current.some((s) => s.annotated) ? 10 : 0) +
          (current.some((s) => s.intent === 'edit') ? 5 : 0);
    } else if (scene) {
      reason = 'scene';
      score = 280 + Math.min(scene, 64);
    } else if (rejected) continue;
    else if (similarity >= 0.37) {
      reason = 'semantic';
      score = 120 + Math.round(100 * similarity);
    } else if (
      previous &&
      !only &&
      (continuation ||
        (!method.id &&
          office.length &&
          /刚才|上面|继续|上一轮|previous|continue|you found/.test(positive)))
    ) {
      reason = 'continued';
      score = 180;
    } else continue;
    candidatesByScore.push({ method, reason, preferred, score: score + (preferred ? 75 : 0) });
  }
  const result: MethodMatch<T>[] = [];
  for (const hit of candidatesByScore.sort((a, b) => b.score - a.score)) {
    if (
      result.some(
        ({ method: m }) =>
          normalize(m.name) === normalize(hit.method.name) || m.steps === hit.method.steps
      )
    )
      continue;
    result.push(hit);
    if (result.length === 3) break;
  }
  return result;
}

export function chooseWorkMethods<T extends Candidate>(
  candidates: readonly T[],
  prompt: string,
  previouslySelected?: (method: T) => boolean
) {
  return matchWorkMethods(candidates, prompt, previouslySelected ? { previouslySelected } : {}).map(
    ({ method }) => method
  );
}
