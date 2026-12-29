import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const { jobs } = parse(readFileSync('.github/workflows/verify.yml', 'utf8'));
const eligible = ['prepare', 'source-checks', 'client-tests', 'client-builds', 'backend-tests'];

it.each(eligible)('%s tries the local seed before falling back to shallow checkout', (job) => {
  const [seed, checkout] = jobs[job].steps;
  expect(seed).toMatchObject({
    id: 'seeded',
    if: "github.repository == 'TongmingLAIC/KeeCo' && runner.environment == 'self-hosted'",
    run: `if [ -x /usr/local/bin/keeco-job-cache.sh ]; then
  /usr/local/bin/keeco-job-cache.sh checkout
fi
`
  });
  expect(checkout).toMatchObject({
    uses: 'actions/checkout@v4',
    if: "steps.seeded.outputs.hit != 'true'",
    with: { 'fetch-depth': 1, 'persist-credentials': false }
  });
});

it('keeps the seed out of all other jobs', () => {
  for (const job of Object.keys(jobs).filter((name) => !eligible.includes(name))) {
    expect(jobs[job].steps, job).not.toContainEqual(expect.objectContaining({ id: 'seeded' }));
  }
});

it('checks out two commits on a hosted runner for scope classification', () => {
  expect(jobs.scope['runs-on']).toBe('ubuntu-latest');
  expect(jobs.scope.steps).toContainEqual({
    uses: 'actions/checkout@v4',
    with: { 'fetch-depth': 2 }
  });
});

it('pins uv for backend tests', () => {
  expect(jobs['backend-tests'].steps).toContainEqual({
    uses: 'astral-sh/setup-uv@v5',
    with: { version: '0.14.0', 'python-version': '3.12', 'enable-cache': false }
  });
});
