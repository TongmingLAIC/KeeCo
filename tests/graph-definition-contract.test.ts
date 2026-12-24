import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parseAgentSpec as backend,
  SpecificationParseError as BackendError
} from '../packages/agent-platform/src/graph-definition/parser.js';
import {
  parseAgentSpec as frontend,
  normalizeAgentSpec,
  stableCanonicalJSON,
  SpecificationParseError as FrontendError
} from '@keeco/plugins/agents/client/lifecycle/schema';
import { parseAgentSpec as shared } from '@keeco/contracts/graph-definition-parser';

const base = () =>
  JSON.parse(readFileSync('src/client/testdata/canonical-agent-spec.golden.json', 'utf8'))
    .canonical;
describe('shared graph grammar', () => {
  it('uses one parser and one typed error across publication and authoring', () => {
    expect(frontend).toBe(shared);
    expect(backend).toBe(shared);
    expect(FrontendError).toBe(BackendError);
  });
  it.each([
    {},
    { research: { sources: [], htmlReports: false } },
    {
      research: {
        sources: [{ url: 'https://example.com/research/', scope: 'prefix' }],
        htmlReports: true
      }
    },
    { authoringExecution: { tools: ['browser.open'], browserFixture: { html: '<p>Material</p>' } } }
  ])('preserves policy declarations through load, edit and serialization: %j', (extra) => {
    const source = { ...base(), ...extra };
    const loaded = frontend(structuredClone(source));
    const edited = normalizeAgentSpec({
      ...loaded,
      metadata: { ...loaded.metadata, name: 'Edited' }
    });
    expect(backend(edited)).toMatchObject(extra);
    expect(JSON.parse(stableCanonicalJSON(edited))).toMatchObject(extra);
    expect(source.metadata.name).not.toBe('Edited');
  });
  it.each([
    { research: { sources: [], htmlReports: 'false' } },
    {
      research: {
        sources: [{ url: 'file:///private/material', scope: 'page' }],
        htmlReports: false
      }
    },
    { research: { sources: [], htmlReports: false, extra: true } },
    { authoringExecution: { tools: [] } },
    { authoringExecution: { tools: ['invalid tool'] } },
    { undeclaredField: true }
  ])('rejects the same malformed policy in both consumers: %j', (extra) => {
    const input = { ...base(), ...extra };
    for (const parse of [frontend, backend]) expect(() => parse(input)).toThrow(BackendError);
  });
});
