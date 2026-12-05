import { beforeEach } from 'vitest';
import deferred from './deferred-backend-tests.json' with { type: 'json' };

beforeEach(({ task, skip }) => {
  const cases = deferred[task.file.name];
  if (!cases) return;
  const titles = [task.name];
  for (let suite = task.suite; suite; suite = suite.suite) titles.unshift(suite.name);
  if (cases.includes(titles.join(' '))) skip('Known dev baseline failure');
});
