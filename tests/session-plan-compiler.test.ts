import { describe, expect, it } from 'vitest';
import type {
  SessionPlan,
  SessionPlanArgument,
  SessionPlanCall,
  SessionPlanOperations
} from '@keeco/contracts';
import { compileSessionPlan as compilePlan } from '@keeco/agent-runtime/graph';
import { type BoundTool } from '@keeco/agent-runtime';

const pin: BoundTool = {
  capability: 'session.resource.read',
  capabilityVersion: '1.0.0',
  plugin: null,
  operations: []
};
const text = { type: 'string' };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required
});
const operations: SessionPlanOperations = {
  'session.resource.read': {
    title: '读取资料',
    inputSchema: object({ resourceId: text, versionRef: text }),
    outputSchema: object({ resourceId: text, versionRef: text, text })
  },
  'connector.calendar.events': {
    title: '日程',
    inputSchema: object({ calendarId: text, limit: { type: 'integer' } }, ['calendarId']),
    outputSchema: object({ events: { type: 'array', items: object({ id: text, title: text }) } })
  }
};
const calendar: BoundTool = {
  ...pin,
  capability: 'connector.calendar.events',
  connector: {
    connectorId: 'calendar',
    connectionId: null,
    ownerAccountId: null,
    visibility: 'personal',
    accountLabel: null,
    grantedOperations: ['events']
  }
};
const compileSessionPlan = (plan: SessionPlan, tools: readonly BoundTool[]) =>
  compilePlan(plan, tools, operations);
const read = (id: string): SessionPlanCall => ({
  id,
  op: 'session.resource.read',
  args: { resourceId: { input: 'doc' }, versionRef: { input: 'rev' } }
});
const proposal: SessionPlan = {
  version: 'session-plan/v1',
  title: '核对两份资料',
  inputs: { doc: 'doc', rev: 'rev' },
  steps: [
    {
      parallel: { left: [read('A')], right: [read('B')] },
      join: { mode: 'all', export: { content: 'left.A.text' } }
    }
  ],
  return: ['content']
};
describe('Session plan admission', () => {
  it('rejects duplicated branch calls with a repair that preserves the parallel structure', () => {
    expect(() =>
      compileSessionPlan({ ...proposal, steps: [read('A'), ...proposal.steps] }, [pin])
    ).toThrow('A parallel container has only parallel and join, no id');
    const step = proposal.steps[0]!;
    if (!('parallel' in step)) throw new Error('missing parallel');
    const dependent: SessionPlanCall = {
      id: 'C',
      op: 'session.resource.read',
      args: { resourceId: { from: 'A.resourceId' }, versionRef: { from: 'A.versionRef' } }
    };
    const corrected = {
      ...step,
      parallel: { left: [read('A'), dependent], right: [read('B')] },
      join: { mode: 'all' as const, export: { content: 'left.C.text' } }
    };
    expect(() => compileSessionPlan({ ...proposal, steps: [corrected] }, [pin])).not.toThrow();
    expect(() =>
      compileSessionPlan(
        { ...proposal, steps: [{ ...corrected, id: 'container' }] } as SessionPlan,
        [pin]
      )
    ).toThrow();
  });
  it('pins the exact implementation and produces the same graph for the same branches', () => {
    const compiled = compileSessionPlan(proposal, [pin]);
    const step = proposal.steps[0]!;
    if (!('parallel' in step)) throw new Error('missing parallel');
    const reordered = {
      ...step,
      parallel: { right: step.parallel.right!, left: step.parallel.left! }
    };
    expect(compileSessionPlan({ ...proposal, steps: [reordered] }, [pin]).plan.digest).toBe(
      compiled.plan.digest
    );
    expect(compiled.tools).toEqual([pin]);
    expect(() => compileSessionPlan(proposal, [])).toThrow('unbound');
    expect(() =>
      compileSessionPlan(proposal, [{ ...pin, capabilityVersion: 'unresolved' }])
    ).toThrow('unbound');
  });
  it('rejects unknown or cross-branch inputs, invalid exports and duplicate aliases before creating a Run', () => {
    const scoped = (from: string) => ({
      ...read('C'),
      op: 'session.resource.read' as const,
      args: { resourceId: { from }, versionRef: { input: 'rev' } }
    });
    expect(() =>
      compileSessionPlan(
        {
          ...proposal,
          steps: [
            {
              parallel: { left: [read('A')], right: [scoped('A.resourceId')] },
              join: { mode: 'all', export: { v: 'left.A.text' } }
            }
          ],
          return: ['v']
        },
        [pin]
      )
    ).toThrow('unavailable_reference');
    expect(() => compileSessionPlan({ ...proposal, steps: [read('A'), read('A')] }, [pin])).toThrow(
      'duplicate'
    );
    expect(() => compileSessionPlan({ ...proposal, inputs: {} }, [pin])).toThrow('unknown_input');
    expect(() => compileSessionPlan({ ...proposal, return: ['A.text'] }, [pin])).toThrow(
      'unavailable_reference'
    );
    expect(() =>
      compileSessionPlan(
        {
          ...proposal,
          steps: [
            read('X'),
            {
              parallel: { left: [read('A')], right: [read('B')] },
              join: { mode: 'all', export: { content: 'left.X.text' } }
            }
          ]
        },
        [pin]
      )
    ).toThrow('invalid_export');
  });
  it('names the field, parameter or type that does not fit before anything is read', () => {
    const compileCalls = (...steps: SessionPlanCall[]) =>
      compileSessionPlan({ ...proposal, steps, return: [`${steps.at(-1)!.id}.events`] }, [
        pin,
        calendar
      ]);
    const events = (args: Record<string, SessionPlanArgument>, id = 'E'): SessionPlanCall => ({
      id,
      op: 'connector.calendar.events',
      args
    });
    const listed = events({ calendarId: { input: 'doc' } }, 'L');
    expect(() => compileCalls(listed)).not.toThrow();
    expect(() => compileCalls(events({}))).toThrow('missing_argument:E.calendarId');
    expect(() =>
      compileCalls(events({ calendarId: { input: 'doc' }, day: { literal: 'x' } }))
    ).toThrow('unknown_argument:E.day. connector.calendar.events takes: calendarId, limit');
    expect(() =>
      compileCalls(events({ calendarId: { input: 'doc' }, limit: { literal: 'x' } }))
    ).toThrow('type_mismatch:E.limit');
    expect(() => compileCalls(listed, events({ calendarId: { from: 'L.calendar' } }))).toThrow(
      'the fields are: events'
    );
    expect(() =>
      compileCalls(listed, {
        ...events({ calendarId: { item: 'id' } }),
        each: { from: 'L.events', where: { owner: { literal: 'x' } } }
      })
    ).toThrow('unknown_field');
    expect(() => compileCalls(events({ calendarId: { item: 'id' } }))).toThrow(
      'item_requires_each'
    );
  });
  it('refuses a filter or reduction its declared fields cannot support', () => {
    const compute = (spec: NonNullable<SessionPlanCall['compute']>[string], name = 'value') =>
      compileSessionPlan(
        {
          ...proposal,
          steps: [
            {
              id: 'E',
              op: 'connector.calendar.events',
              args: { calendarId: { input: 'doc' } },
              compute: { [name]: spec }
            }
          ],
          return: ['E.' + name]
        },
        [calendar]
      );
    expect(() => compute({ list: 'events', count: true })).not.toThrow();
    expect(() => compute({ list: 'events', count: true }, 'events')).toThrow('compute_conflict');
    expect(() => compute({ list: 'events', sum: 'title' })).toThrow('type_mismatch');
    expect(() => compute({ list: 'events', count: true, max: 'title' })).toThrow(
      'compute_ambiguous'
    );
    expect(() => compute({ list: 'events', fields: ['owner'] })).toThrow('unknown_field');
    expect(() => compute({ list: 'events.title.x', count: true })).toThrow('unknown_field');
    expect(() =>
      compute({ list: 'events', where: { title: { gt: { literal: 3 } } }, count: true })
    ).toThrow('type_mismatch');
  });
  it('sends no result of one application to another', () => {
    const steps: SessionPlanCall[] = [
      read('A'),
      { id: 'E', op: 'connector.calendar.events', args: { calendarId: { from: 'A.text' } } }
    ];
    expect(() =>
      compileSessionPlan({ ...proposal, steps, return: ['E.events'] }, [pin, calendar])
    ).toThrow('transfer_unsupported');
  });
});
