import {
  meetingModelReply,
  meetingToolResultJson,
  sendMeetingModelReply
} from '../scripts/acceptance/meeting-model.mjs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runMeetingQuality } from '../scripts/acceptance/meeting-quality.js';
import { meetingQualityCases } from '../scripts/acceptance/meeting-quality-cases.js';
import { meetingSkillDefinitions } from '../packages/plugins/src/modules/meeting/index.js';

it('keeps semantic quality pending even when all cases have valid but useless output, and cleans failures without leaking credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-quality-report-'));
  const apiKey = 'isolated-fixture-secret-never-in-report';
  let invalid = false;
  let sentInvalidDigest = false;
  let calls = 0;
  let authenticated = true;
  const wire = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(parts).toString()) as { stream?: boolean };
    calls += 1;
    authenticated &&= request.headers.authorization === `Bearer ${apiKey}`;
    if (sentInvalidDigest) {
      // End this deliberately broken exchange. Repeating a malformed update
      // forever would test the cancellation deadline instead of failure cleanup.
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'fixture invocation refused' } }));
      return;
    }
    const reply = meetingModelReply(body);
    const operation = reply.tool_calls?.[0]?.function;
    if (operation?.name === 'meeting_notes_update') {
      sentInvalidDigest = invalid;
      const args = JSON.parse(operation.arguments);
      args.digest = invalid
        ? { notes: apiKey }
        : {
            notes: [],
            overview: [],
            decisions: [],
            requirements: [],
            issues: [],
            risks: [],
            actions: [],
            questions: []
          };
      operation.arguments = JSON.stringify(args);
    }
    sendMeetingModelReply(response, body, reply);
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  try {
    const baseUrl = `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`;
    const result = await runMeetingQuality(
      { baseUrl, apiKey, model: 'fixture' },
      { evidence: join(root, 'valid'), provenance: 'protocol-fixture', timeoutMs: 120000 }
    );
    expect(result.pipelinePassed).toBe(true);
    expect(result.cleaned).toBe(true);
    expect(result.qualityStatus).toBe('awaiting-content-review');
    expect(result.results).toHaveLength(4);
    expect(result.results.map((item) => item.transcript.map((source) => source.text))).toEqual(
      meetingQualityCases.map((item) => item.transcript)
    );
    expect(result.results.map((item) => item.digest?.notes)).toEqual(
      meetingQualityCases.map(() => [])
    );
    expect(result).not.toHaveProperty('passed');
    expect(authenticated).toBe(true);
    expect(calls).toBeGreaterThan(4);
    expect(await readFile(join(root, 'valid', 'review.md'), 'utf8')).toContain('尚未逐项复核');
    invalid = true;
    const failed = await runMeetingQuality(
      { baseUrl, apiKey, model: 'fixture' },
      {
        evidence: join(root, 'invalid'),
        provenance: 'protocol-fixture',
        cases: [meetingQualityCases[0]],
        // Includes a fresh host, model setup and the deliberately rejected exchange.
        timeoutMs: 60000
      }
    );
    expect(sentInvalidDigest).toBe(true);
    expect(failed.pipelinePassed).toBe(false);
    expect(failed.cleaned).toBe(true);
    expect(failed.failure).toBe('pipeline-failed');
    expect(await readFile(join(root, 'invalid', 'report.json'), 'utf8')).not.toContain(apiKey);
  } finally {
    wire.closeAllConnections();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 240000);

it('runs all four published skills, verifies full original evidence receipts and rejects skipped evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-quality-skills-'));
  let skipEvidence = false;
  let sequence = 0;
  const instructions = new Map<string, string>();
  const wire = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(parts).toString()) as {
      stream?: boolean;
      tools?: unknown[];
      messages: Array<{ role: string; content: string }>;
    };
    const requestSkill = /请先阅读「([^」]+)」的技能说明/;
    const skillStart = body.messages.findLastIndex(
      (message) => message.role === 'user' && requestSkill.test(message.content)
    );
    if (skillStart < 0) {
      sendMeetingModelReply(response, body, meetingModelReply(body));
      return;
    }
    let call: { name: string; arguments: string } | undefined;
    if (body.tools?.length) {
      const results = body.messages.slice(skillStart).filter((message) => message.role === 'tool');
      const last = results.at(-1);
      const page = last ? JSON.parse(meetingToolResultJson(last.content)) : undefined;
      if (!skipEvidence) {
        if (!last)
          call = {
            name: 'tools_load',
            arguments: JSON.stringify({ names: ['skill.read', 'meeting.transcript.read'] })
          };
        else if (results.length === 1)
          call = {
            name: 'skill_read',
            arguments: JSON.stringify({
              name: requestSkill.exec(body.messages[skillStart]!.content)![1]
            })
          };
        else if (page.instructions) {
          for (const item of page.instructions) instructions.set(item.revisionId, item.text);
          call = { name: 'meeting_transcript_read', arguments: '{}' };
        } else if (page.next)
          call = { name: 'meeting_transcript_read', arguments: JSON.stringify(page.next) };
      }
    }
    const content = body.tools?.length
      ? '已核对原文；此固定答复仅测试协议，不代表内容质量通过。[转写 1]'
      : JSON.stringify({
          notes: [],
          overview: [],
          decisions: [],
          requirements: [],
          issues: [],
          risks: [],
          actions: [],
          questions: []
        });
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = call
        ? {
            role: 'assistant',
            ...(call.name === 'tools_load'
              ? {
                  content: '我先查找读取转写的工具。',
                  reasoning_content: '内部推理不得写入验收报告。'
                }
              : {}),
            tool_calls: [
              { index: 0, id: `quality-call-${++sequence}`, type: 'function', function: call }
            ]
          }
        : { role: 'assistant', content };
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`
      );
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }]
        })
      );
    }
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  try {
    const provider = {
      baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
      apiKey: 'fixture-only',
      model: 'fixture'
    };
    const result = await runMeetingQuality(provider, {
      evidence: join(root, 'complete'),
      provenance: 'protocol-fixture',
      includeSkills: true,
      timeoutMs: 180000
    });
    expect(result.failure).toBeNull();
    expect(result.pipelinePassed).toBe(true);
    expect(result.cleaned).toBe(true);
    expect(result.qualityStatus).toBe('awaiting-content-review');
    expect(result.results).toHaveLength(4);
    for (const item of result.results) {
      expect(item.skill?.instructionRead).toBe(true);
      expect(item.skill?.readPositions).toEqual(item.transcript.map((source) => source.position));
      expect(item.skill?.readPositions.length).toBeGreaterThan(80);
      expect(item.skill?.output).toContain('固定答复仅测试协议');
      expect(
        item.skill?.messages.some((message) => message.text === '我先查找读取转写的工具。')
      ).toBe(false);
      expect(item.skill?.messages.at(-1)?.text).toContain('固定答复仅测试协议');
      expect(JSON.stringify(item.skill?.messages)).not.toContain('内部推理不得写入验收报告。');
      const definition = meetingSkillDefinitions.find((skill) => skill.key === item.skill!.key)!;
      expect(instructions.get(item.skill!.revisionId)).toBe(definition.instruction);
    }
    skipEvidence = true;
    const failed = await runMeetingQuality(provider, {
      evidence: join(root, 'skipped'),
      provenance: 'protocol-fixture',
      includeSkills: true,
      cases: [meetingQualityCases[0]],
      // Includes host setup and a full meeting pipeline before the negative skill case.
      timeoutMs: 90000
    });
    expect(failed.pipelinePassed).toBe(false);
    expect(failed.cleaned).toBe(true);
    expect(failed.failure).toBe('pipeline-failed');
    expect(failed.results[0]?.skill?.instructionRead).toBe(false);
    expect(failed.results[0]?.skill?.readComplete).toBe(false);
    expect(failed.results[0]?.skill?.readPositions).toEqual([]);
    expect(failed.results[0]?.skill?.output).toContain('固定答复仅测试协议');
  } finally {
    wire.closeAllConnections();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 360000);
