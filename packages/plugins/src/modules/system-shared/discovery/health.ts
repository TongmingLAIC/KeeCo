const systemSteps = 'device.health.steps';
const motionSteps = 'device.steps.read';
const sinceBoot = 'device.steps.counter';
const healthSummary = 'device.health.summary';
export function healthRequest(part: string) {
  const count =
    /步数|走了?(?:多少|几)步|多少步|计步器|\b(?:step count|pedometer|how many steps|steps (?:today|yesterday|since))\b/iu.test(
      part
    );
  const metric =
    /心率|体重|睡了多久|睡眠时长|运动时长|锻炼时长|\b(?:heart rate|body weight|sleep duration|workout duration)\b/iu.test(
      part
    );
  if (!count && !metric) return;
  if (
    /闹钟|计时器|通知|提醒我|(?:设置|设定).*目标|\b(?:alarm|timer|remind me|set a goal)\b/iu.test(
      part
    )
  )
    return;
  const health = /健康|来源|\b(?:health|sources?)\b/iu.test(part);
  const requested = [];
  if (count) {
    if (/开机|重启|since (?:boot|reboot|restart)/iu.test(part)) requested.push(sinceBoot);
    else if (/运动与健身|计步器|爬楼|步行距离|core motion|pedometer/iu.test(part) && !health)
      requested.push(motionSteps);
    else requested.push(systemSteps, ...(health ? [] : [motionSteps]));
  }
  if (metric) requested.push(healthSummary);
  return requested;
}

export function healthEntry(name: string) {
  return [systemSteps, motionSteps, sinceBoot, healthSummary].includes(name);
}

// Prefer the system health store when it is bound, otherwise retain motion as a fallback.
export function healthCandidates(
  preferred: ReadonlySet<string>,
  candidates: ReadonlyArray<{ name: string }>
) {
  const withHealth =
    preferred.has(systemSteps) && candidates.some(({ name }) => name === systemSteps);
  return (name: string) => !(withHealth && name === motionSteps);
}
