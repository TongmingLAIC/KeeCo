import { ensureTestLocalOwner } from './helpers/local-owner.js';
// Deterministic failure-boundary tests. These are not real-model product acceptance.
import { expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  UnifiedDataStore,
  analyzeData,
  textDigest,
  executeAnalysisPlan,
  locateQuote,
  type AnalysisPlan,
  type VersionRef,
  type DataInvocation
} from '@keeco/plugins/data';
import { openUnifiedDataStore } from './helpers/local-stores.js';
let root: string,
  db: SqliteDatabase,
  data: UnifiedDataStore,
  plan: AnalysisPlan,
  review: boolean,
  reads: Map<string, string>;
const inv: DataInvocation = {
  subjectId: newEntityId(),
  operationId: newEntityId(),
  installationId: newEntityId(),
  releaseDigest: 'sha256:' + 'a'.repeat(64),
  signal: new AbortController().signal
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-natural-'));
  db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  await ensureTestLocalOwner(db);
  reads = new Map();
  review = true;
  plan = {
    findings: [],
    steps: [],
    outputs: [],
    rationale: 'Answer the user from sources.',
    ruleCitations: [],
    limitations: []
  };
  data = await openUnifiedDataStore(
    db,
    { read: async (_inv, s) => reads.get(s.digest)! },
    {
      plan: async () => null,
      analyze: async () => plan,
      verify: async () => ({
        supported: review,
        issues: review ? [] : ['The claim contradicts the source.']
      })
    },
    { authorize: async () => {} }
  );
});
afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
async function source(name: string, text: string, kind: 'document' | 'table' = 'document') {
  const ref: VersionRef = {
    resource: { kind: 'keeco', owner: 'artifact', entityId: newEntityId() },
    revision: '1',
    digest: textDigest(text),
    readMode: 'immutable'
  };
  reads.set(ref.digest, text);
  await data.store(inv, ref, kind, null, name);
  return ref;
}
it('analyzes an ordinary document without embedding or special condition syntax', async () => {
  await source('交付约定.txt', '交付物应在周五提交。验收未通过的项目不能支付尾款。');
  plan.findings = [
    {
      statement: '未验收项目不能付尾款。',
      citations: [{ source: 's1', quote: '验收未通过的项目不能支付尾款。' }]
    }
  ];
  const result = await analyzeData(data, inv, { question: '付款有哪些限制？' });
  expect(result.status).toBe('supported');
  expect(result.sources[0]?.quote).toBe('验收未通过的项目不能支付尾款。');
});
it('rejects invented quotes and semantically unsupported claims without leaking a candidate answer', async () => {
  await source('普通说明.txt', '不得将未验收项目计入应付款。');
  plan.findings = [
    { statement: '未验收可以付款。', citations: [{ source: 's1', quote: '未验收项目可付款' }] }
  ];
  expect((await analyzeData(data, inv, { question: '能否付款？' })).issues.join()).toContain(
    'unverified_quote'
  );
  plan.findings[0]!.citations[0]!.quote = '不得将未验收项目计入应付款。';
  review = false;
  const result = await analyzeData(data, inv, { question: '能否付款？' });
  expect(result.status).toBe('insufficient');
  expect(result.findings).toEqual([]);
  expect(result.sources).toEqual([]);
});
async function relational(right = '编号,金额,币种\na,9007199254740993.01,CNY\nb,0.20,USD\n') {
  await source('订单.csv', '订单,状态\na,完成\nb,完成\nc,取消\n', 'table');
  await source('回款.csv', right, 'table');
  plan.steps = [
    {
      operation: 'filter',
      id: 'done',
      input: 's1',
      conditions: [{ column: '状态', operator: 'eq', value: '完成' }]
    },
    {
      operation: 'join',
      id: 'joined',
      left: 'done',
      right: 's2',
      leftKey: '订单',
      rightKey: '编号',
      rightPrefix: '回款.'
    },
    {
      operation: 'aggregate',
      id: 'totals',
      input: 'joined',
      groupBy: ['回款.币种'],
      metrics: [{ name: '合计', operation: 'sum', column: '回款.金额' }]
    }
  ];
  plan.outputs = ['joined', 'totals'];
}
it('joins different ordinary column names, retains row evidence and computes big decimals by currency', async () => {
  await relational();
  const result = await analyzeData(data, inv, { question: '完成订单分币种汇总回款，并列明细。' });
  expect(result.status).toBe('supported');
  expect(result.outputs[1]?.rows.map((r) => r.values)).toEqual([
    { '回款.币种': 'CNY', 合计: '9007199254740993.01' },
    { '回款.币种': 'USD', 合计: '0.20' }
  ]);
  expect(result.sources.some((e) => e.name === '回款.csv' && e.locator === 'csv:record:2')).toBe(
    true
  );
});
it.each([
  ['编号,金额,币种\na,1.00,CNY\na,2.00,CNY\nb,0.20,CNY\n', 'ambiguous_join'],
  ['编号,金额,币种\na,1.00,CNY\n', 'missing_join'],
  ['编号,金额,币种\na,1.001,CNY\nb,2.00,CNY\n', 'invalid_decimal']
])('rejects unsafe numeric/relationship assumptions', async (text, issue) => {
  await relational(text);
  const result = await analyzeData(data, inv, { question: '汇总回款' });
  expect(result.status).toBe('insufficient');
  expect(result.outputs).toEqual([]);
  expect(result.issues.join()).toContain(issue);
});
it('rejects arbitrary execution and unknown dependency references', async () => {
  await relational();
  plan.steps[0] = {
    operation: 'filter',
    id: 'done',
    input: 'DROP TABLE users',
    conditions: [{ column: '状态', operator: 'eq', value: '完成' }]
  };
  const sources = new Map((await data.list(inv)).map((r, i) => [`s${i + 1}`, r]));
  expect(() => executeAnalysisPlan(plan, sources)).toThrow('unknown_table');
});
it('refuses mixed currencies when the model omits grouping', async () => {
  await relational();
  const step = plan.steps[2];
  if (step?.operation === 'aggregate') step.groupBy = [];
  const result = await analyzeData(data, inv, { question: '合计回款' });
  expect(result.issues.join()).toContain('mixed_units_require_grouping');
  expect(result.outputs).toEqual([]);
});
it('rechecks the original after semantic review before publishing', async () => {
  const ref = await source('政策.md', '应在验收通过之后付款。');
  plan.findings = [
    {
      statement: '付款需要先通过验收。',
      citations: [{ source: 's1', quote: '应在验收通过之后付款。' }]
    }
  ];
  data.models.verify = async () => {
    reads.set(ref.digest, '未授权替换');
    return { supported: true, issues: [] };
  };
  const result = await analyzeData(data, inv, { question: '何时付款？' });
  expect(result.issues).toContain('source_changed');
  expect(result.findings).toEqual([]);
});
it('retains authorization checks after semantic review', async () => {
  await source('政策.md', '应在验收通过之后付款。');
  plan.findings = [
    {
      statement: '付款需要先通过验收。',
      citations: [{ source: 's1', quote: '应在验收通过之后付款。' }]
    }
  ];
  let revoked = false;
  data.models.verify = async () => {
    revoked = true;
    return { supported: true, issues: [] };
  };
  data.authority.authorize = async () => {
    if (revoked) throw Error('revoked');
  };
  await expect(analyzeData(data, inv, { question: '何时付款？' })).rejects.toThrow('revoked');
});
it('keeps final source verification inside the original read scope and model calls outside it', async () => {
  await source('政策.md', '应在验收通过之后付款。');
  plan.findings = [
    {
      statement: '付款需要先通过验收。',
      citations: [{ source: 's1', quote: '应在验收通过之后付款。' }]
    }
  ];
  let reading = false,
    scopes = 0;
  data.authority.withRead = async <T>(_invocation: DataInvocation, task: () => Promise<T>) => {
    expect(reading).toBe(false);
    reading = true;
    scopes++;
    try {
      return await task();
    } finally {
      reading = false;
    }
  };
  const read = data.resources.read;
  data.resources.read = async (...args) => {
    if (!reading) throw new Error('source_read_scope_missing');
    return read(...args);
  };
  data.models.analyze = async () => {
    expect(reading).toBe(false);
    return plan;
  };
  data.models.verify = async () => {
    expect(reading).toBe(false);
    return { supported: true, issues: [] };
  };
  expect((await analyzeData(data, inv, { question: '何时付款？' })).status).toBe('supported');
  expect(scopes).toBe(2);
  expect(reading).toBe(false);
});
async function catalogPolicy(revokeAfterRead: boolean) {
  await db.query('CREATE TABLE catalog_policy (enabled INTEGER)');
  await db.query('INSERT INTO catalog_policy VALUES (1)');
  await db.query('CREATE TABLE query_accounting (value INTEGER)');
  const guards = [{ sql: 'SELECT 1 FROM catalog_policy WHERE enabled=1', expectRows: 1 }];
  data.authority.authorize = async () => {
    await db.withCommitGuard(guards, () => db.query('SELECT 1'));
  };
  data.authority.withRead = async <T>(_invocation: DataInvocation, task: () => Promise<T>) =>
    db.withReadConsumerGuard(async () => {
      const result = await db.withCommitGuard(guards, task);
      if (revokeAfterRead) await db.query('UPDATE catalog_policy SET enabled=0');
      return result;
    });
}
it('refuses catalog consumption revoked after reading, before invoking the planner', async () => {
  await source('政策.md', '应在验收通过之后付款。');
  await catalogPolicy(true);
  let planned = false;
  data.models.analyze = async () => {
    planned = true;
    return plan;
  };
  await expect(analyzeData(data, inv, { question: '何时付款？' })).rejects.toThrow(
    'sqlite_compare_and_swap_failed'
  );
  expect(planned).toBe(false);
  // Failed source consumption must not retain a guard on unrelated accounting.
  await db.query('INSERT INTO query_accounting VALUES (1)');
  expect((await db.query('SELECT value FROM query_accounting')).rows).toHaveLength(1);
});
it('ends catalog consumption before model accounting while preserving publication revalidation', async () => {
  await source('政策.md', '应在验收通过之后付款。');
  plan.findings = [
    {
      statement: '付款需要先通过验收。',
      citations: [{ source: 's1', quote: '应在验收通过之后付款。' }]
    }
  ];
  await catalogPolicy(false);
  data.models.analyze = async () => {
    await db.query('UPDATE catalog_policy SET enabled=0');
    await db.query('INSERT INTO query_accounting VALUES (1)');
    return plan;
  };
  await expect(analyzeData(data, inv, { question: '何时付款？' })).rejects.toThrow(
    'sqlite_compare_and_swap_failed'
  );
  expect((await db.query('SELECT value FROM query_accounting')).rows).toHaveLength(1);
});
it('maps whitespace-only quote differences back to exact original offsets, never paraphrases', () => {
  const text = '开始：Knowledge\n  and\t Actions；不得付款。';
  expect(locateQuote(text, 'Knowledge and Actions')).toEqual({
    offset: 3,
    quote: 'Knowledge\n  and\t Actions'
  });
  expect(locateQuote(text, '可以付款。')).toBeNull();
  expect(locateQuote(text, 'knowledge and Actions')).toBeNull();
});
it('repairs a rejected quote once without changing the original question or leaking rejected evidence', async () => {
  await source('普通资料.md', '阶段一：验收通过。阶段二：支付尾款。');
  let attempts = 0;
  data.models.analyze = async (_inv, input) => {
    attempts++;
    expect(input.question).toBe('付款分几步？');
    if (attempts === 1)
      return {
        ...plan,
        findings: [{ statement: '付款前验收', citations: [{ source: 's1', quote: '付款前验收' }] }]
      };
    expect(input.repair?.issue).toContain('unverified_quote');
    return {
      ...plan,
      findings: [
        {
          statement: '先验收，后支付尾款。',
          citations: [{ source: 's1', quote: '阶段一：验收通过。阶段二：支付尾款。' }]
        }
      ]
    };
  };
  const result = await analyzeData(data, inv, { question: '付款分几步？' });
  expect(attempts).toBe(2);
  expect(result.status).toBe('supported');
  expect(result.sources).toHaveLength(1);
  expect(result.sources[0]?.id).toBe('E1');
});
