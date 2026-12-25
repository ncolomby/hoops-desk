// The agent loop with a scripted model: each test lists the model's turns in order and checks what
// the loop does with them (runs tools, feeds results back, pauses for confirmation, stops).
import type Anthropic from '@anthropic-ai/sdk';
import { beforeEach, describe, expect, test } from 'vitest';
import { runAgent, systemPrompt } from '@/lib/agent';
import { createPgliteDb, prepare } from '@/lib/db';
import type { ModelClient, ModelRequest, ModelResponse } from '@/lib/model';
import type { ToolContext } from '@/lib/tools';

let ctx: ToolContext;
beforeEach(async () => {
  const db = await createPgliteDb();
  await prepare(db);
  ctx = { db, now: new Date('2027-01-20T12:00:00-05:00') };
});

let nextId = 0;
const text = (t: string): ModelResponse => ({ content: [{ type: 'text', text: t, citations: null }] as any, stop_reason: 'end_turn' });
const call = (...uses: [string, unknown][]): ModelResponse => ({
  content: uses.map(([name, input]) => ({ type: 'tool_use', id: `toolu_${++nextId}`, name, input })) as any,
  stop_reason: 'tool_use',
});

/** A fake model that replies with the scripted turns and records every request it got. */
function scripted(...turns: ModelResponse[]) {
  const requests: ModelRequest[] = [];
  const model: ModelClient = {
    async create(req) {
      requests.push(structuredClone(req));
      const t = turns.shift();
      if (!t) throw new Error('the model was called more times than scripted');
      return t;
    },
  };
  return { model, requests };
}

const user = (t: string): Anthropic.MessageParam => ({ role: 'user', content: t });
const toolResults = (m: Anthropic.MessageParam) => (m.content as Anthropic.ToolResultBlockParam[]);

describe('agent loop', () => {
  test('plain answer: one model call, no tools', async () => {
    const { model, requests } = scripted(text('Hi! Ask me about programs or players.'));
    const r = await runAgent({ model, ctx, messages: [user('hello')] });
    expect(r.status).toBe('done');
    expect(requests).toHaveLength(1);
    expect(requests[0].tools.map((t) => t.name)).toContain('search_programs');
    expect(requests[0].system).toMatch(/Wednesday, January 20, 2027/);
  });

  test('runs read tools and sends their results back', async () => {
    const { model, requests } = scripted(
      call(['search_programs', { ageGroup: 'U12', hasSpotsLeft: true }]),
      text('U12 Skills & Drills has 1 spot and U12 Game Play has 11.'),
    );
    const r = await runAgent({ model, ctx, messages: [user('Which U12 programs have room?')] });
    expect(r.status).toBe('done');
    expect(r.trace).toEqual([expect.objectContaining({ name: 'search_programs', result: 'ok' })]);
    const results = toolResults(requests[1].messages[2]);
    expect(results[0].type).toBe('tool_result');
    expect(JSON.parse(results[0].content as string).map((p: any) => p.spotsLeft)).toEqual([1, 11]);
  });

  test('several tool calls in one turn are all answered in one message', async () => {
    const { model, requests } = scripted(
      call(['search_participants', { name: 'Maya Chen' }], ['search_programs', { ageGroup: 'U12' }]),
      text('Found both.'),
    );
    await runAgent({ model, ctx, messages: [user('Maya and U12 programs')] });
    const results = toolResults(requests[1].messages[2]);
    expect(results.map((b) => b.tool_use_id)).toEqual(['toolu_' + (nextId - 1), 'toolu_' + nextId]);
  });

  test('a tool error goes back to the model as is_error so it can recover', async () => {
    const { model, requests } = scripted(call(['get_program', { programId: 999 }]), call(['search_programs', {}]), text('Here are the programs.'));
    const r = await runAgent({ model, ctx, messages: [user('program 999?')] });
    expect(r.status).toBe('done');
    const first = toolResults(requests[1].messages[2])[0];
    expect(first.is_error).toBe(true);
    expect(first.content).toMatch(/No program with id 999/);
  });

  test('a write pauses for confirmation and changes nothing until approved', async () => {
    const { model } = scripted(
      call(['search_participants', { name: 'Maya Chen' }]),
      call(['register_participant', { participantId: 15, programId: 3 }]),
    );
    const r = await runAgent({ model, ctx, messages: [user('Register Maya Chen in U12 Skills & Drills')] });
    expect(r.status).toBe('needs_confirmation');
    expect(r.pending).toHaveLength(1);
    expect(r.pending[0].summary).toMatch(/^Register Maya Chen/);
    const [{ n }] = await ctx.db.query<{ n: number }>('SELECT count(*)::int n FROM registrations WHERE participant_id = 15');
    expect(n).toBe(0);
    expect(r.messages.at(-1)!.role).toBe('assistant');  // the tool call is waiting for its result
  });

  test('approving runs the write and the model then replies', async () => {
    const first = scripted(call(['register_participant', { participantId: 15, programId: 3 }]));
    const paused = await runAgent({ model: first.model, ctx, messages: [user('Register Maya Chen in U12 Skills & Drills')] });

    const second = scripted(text('Done: Maya is registered. $200.00 is owing.'));
    const r = await runAgent({ model: second.model, ctx, messages: paused.messages, decisions: { [paused.pending[0].toolUseId]: true } });
    expect(r.status).toBe('done');
    const [{ n }] = await ctx.db.query<{ n: number }>('SELECT count(*)::int n FROM registrations WHERE participant_id = 15');
    expect(n).toBe(1);
    const result = toolResults(second.requests[0].messages.at(-1)!)[0];
    expect(JSON.parse(result.content as string).done).toBe(true);
  });

  test('declining sends a "declined" result and changes nothing', async () => {
    const first = scripted(call(['register_participant', { participantId: 15, programId: 3 }]));
    const paused = await runAgent({ model: first.model, ctx, messages: [user('Register Maya')] });
    const second = scripted(text("OK, I won't register her."));
    await runAgent({ model: second.model, ctx, messages: paused.messages, decisions: { [paused.pending[0].toolUseId]: false } });
    const result = toolResults(second.requests[0].messages.at(-1)!)[0];
    expect(result.content).toMatch(/declined/);
    const [{ n }] = await ctx.db.query<{ n: number }>('SELECT count(*)::int n FROM registrations WHERE participant_id = 15');
    expect(n).toBe(0);
  });

  test('a write that would break a rule is not shown for confirmation: the error goes to the model', async () => {
    const { model, requests } = scripted(call(['register_participant', { participantId: 40, programId: 6 }]), text('That clinic is full.'));
    const r = await runAgent({ model, ctx, messages: [user('Add Evan to the shooting clinic')] });
    expect(r.status).toBe('done');
    expect(r.pending).toEqual([]);
    expect(toolResults(requests[1].messages[2])[0].content).toMatch(/full/);
  });

  test('resuming without a decision is refused', async () => {
    const first = scripted(call(['register_participant', { participantId: 15, programId: 3 }]));
    const paused = await runAgent({ model: first.model, ctx, messages: [user('Register Maya')] });
    await expect(runAgent({ model: scripted().model, ctx, messages: paused.messages })).rejects.toThrow(/waiting for a decision/);
  });

  test('stops after the step limit', async () => {
    const { model } = scripted(...Array.from({ length: 3 }, () => call(['search_programs', {}])));
    const r = await runAgent({ model, ctx, messages: [user('loop')], maxSteps: 3 });
    expect(r.status).toBe('step_limit');
  });

  test('the system prompt states the date in Toronto time', () => {
    expect(systemPrompt(new Date('2027-01-01T03:00:00Z'))).toMatch(/Thursday, December 31, 2026/);
  });
});
