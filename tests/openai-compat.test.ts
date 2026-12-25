// The Gemini/Ollama adapter: converting the conversation to the OpenAI format and back, and a full
// agent run (lookup -> pause for confirmation -> approve) through a fake chat-completions API.
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { beforeEach, describe, expect, test } from 'vitest';
import { runAgent } from '@/lib/agent';
import { createPgliteDb, prepare } from '@/lib/db';
import { fromOpenAIResponse, openAICompatClient, simplifySchema, toOpenAIMessages, toOpenAITools, type ChatCompletionsApi } from '@/lib/openai-compat';
import { toolSpecs, type ToolContext } from '@/lib/tools';

type Completion = OpenAI.Chat.Completions.ChatCompletion;

function completion(message: Record<string, unknown>, finish = 'stop'): Completion {
  return {
    id: 'cmpl', object: 'chat.completion', created: 0, model: 'gemini-test',
    choices: [{ index: 0, finish_reason: finish, logprobs: null, message: { role: 'assistant', refusal: null, ...message } }],
  } as unknown as Completion;
}

describe('conversion', () => {
  test('text, tool calls and tool results map to OpenAI messages', () => {
    const msgs: Anthropic.MessageParam[] = [
      { role: 'user', content: 'Which U12 programs have spots?' },
      { role: 'assistant', content: [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 'c1', name: 'search_programs', input: { ageGroup: 'U12' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'c1', content: '[{"name":"U12 Game Play"}]' },
      ] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'get_program', input: { programId: 99 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'No program with id 99.', is_error: true }] },
    ];
    expect(toOpenAIMessages('SYSTEM', msgs)).toEqual([
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'Which U12 programs have spots?' },
      { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_programs', arguments: '{"ageGroup":"U12"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '[{"name":"U12 Game Play"}]' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'get_program', arguments: '{"programId":99}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: 'Error: No program with id 99.' },
    ]);
  });

  test('a response with tool calls becomes tool_use blocks, keeping the raw call', () => {
    const raw = { id: 'call_7', type: 'function', function: { name: 'search_participants', arguments: '{"name":"Maya Chen"}' },
                  extra_content: { google: { thought_signature: 'SIG123' } } };
    const r = fromOpenAIResponse(completion({ content: null, tool_calls: [raw] }, 'tool_calls'));
    expect(r.stop_reason).toBe('tool_use');
    expect(r.content[0]).toMatchObject({ type: 'tool_use', id: 'call_7', name: 'search_participants', input: { name: 'Maya Chen' } });
    expect((r.content[0] as any)._raw).toEqual(raw);
  });

  test('the raw call (with its thought signature) is what gets sent back', () => {
    const raw = { id: 'call_7', type: 'function', function: { name: 'search_participants', arguments: '{"name":"Maya Chen"}' },
                  extra_content: { google: { thought_signature: 'SIG123' } } };
    const r = fromOpenAIResponse(completion({ content: null, tool_calls: [raw] }, 'tool_calls'));
    // The conversation goes to the browser and back as JSON, so make sure it survives that too.
    const roundTrip = JSON.parse(JSON.stringify([{ role: 'assistant', content: r.content }]));
    const out = toOpenAIMessages('S', roundTrip);
    expect((out[1] as any).tool_calls[0]).toEqual(raw);
  });

  test('extra fields on the assistant message are kept and sent back', () => {
    const r = fromOpenAIResponse(completion({ content: 'Hi', extra_content: { google: { thought_signature: 'T1' } } }));
    const out = toOpenAIMessages('S', [{ role: 'assistant', content: r.content as any }]);
    expect(out[1]).toEqual({ role: 'assistant', content: 'Hi', extra_content: { google: { thought_signature: 'T1' } } });
  });

  test('stop reasons, missing ids and bad JSON arguments', () => {
    expect(fromOpenAIResponse(completion({ content: 'Done.' })).stop_reason).toBe('end_turn');
    expect(fromOpenAIResponse(completion({ content: 'Cut off' }, 'length')).stop_reason).toBe('max_tokens');
    const r = fromOpenAIResponse(completion({ content: null, tool_calls: [{ id: '', type: 'function', function: { name: 'get_program', arguments: '{bad' } }] }, 'tool_calls'));
    const use = r.content[0] as Anthropic.ToolUseBlock;
    expect(use.id).toMatch(/^call_/);
    expect(use.input).toEqual({ _unparseable_arguments: '{bad' });
  });

  test('tool schemas are reduced to what Gemini accepts', () => {
    const tools = toOpenAITools(toolSpecs());
    expect(tools).toHaveLength(9);
    const json = JSON.stringify(tools);
    for (const banned of ['$schema', 'additionalProperties', 'exclusiveMinimum', 'pattern', '9007199254740991']) expect(json).not.toContain(banned);
    const get = tools.find((t) => t.function.name === 'get_program')!;
    expect(get.function.parameters).toEqual({ type: 'object', properties: { programId: { type: 'integer', minimum: 1 } }, required: ['programId'] });
    expect(simplifySchema({ type: 'number', exclusiveMinimum: 0 })).toEqual({ type: 'number', minimum: 0 });
  });
});

describe('a full agent run through the adapter', () => {
  let ctx: ToolContext;
  beforeEach(async () => {
    const db = await createPgliteDb();
    await prepare(db);
    ctx = { db, now: new Date('2027-01-20T12:00:00-05:00') };
  });

  /** A fake chat-completions API that plays scripted replies and records each request body. */
  function fakeApi(...replies: Completion[]) {
    const bodies: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming[] = [];
    const api: ChatCompletionsApi = {
      async create(body) {
        bodies.push(structuredClone(body));
        const r = replies.shift();
        if (!r) throw new Error('called more times than scripted');
        return r;
      },
    };
    return { api, bodies };
  }

  test('lookup, pause for confirmation, approve, reply', async () => {
    const sig = { google: { thought_signature: 'SIG-A' } };
    const first = fakeApi(
      completion({ content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_participants', arguments: '{"name":"Maya Chen"}' }, extra_content: sig }] }, 'tool_calls'),
      completion({ content: 'She is U12 and there is 1 spot.', tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'register_participant', arguments: '{"participantId":15,"programId":3}' } }] }, 'tool_calls'),
    );
    const paused = await runAgent({ model: openAICompatClient(first.api, 'gemini-test'), ctx, messages: [{ role: 'user', content: 'Register Maya Chen in U12 Skills & Drills' }] });
    expect(paused.status).toBe('needs_confirmation');
    expect(paused.pending[0].summary).toMatch(/^Register Maya Chen/);

    // The second request carried the first tool call back with its signature, and the tool's result.
    const second = first.bodies[1];
    expect(second.model).toBe('gemini-test');
    expect((second.messages[2] as any).tool_calls[0].extra_content).toEqual(sig);
    expect(second.messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(JSON.parse((second.messages[3] as any).content)[0].name).toBe('Maya Chen');
    expect(second.tools).toHaveLength(9);

    // The browser sends the conversation back as JSON with the staff member's approval.
    const resume = fakeApi(completion({ content: 'Done. Maya Chen is registered.' }));
    const done = await runAgent({
      model: openAICompatClient(resume.api, 'gemini-test'), ctx,
      messages: JSON.parse(JSON.stringify(paused.messages)),
      decisions: { call_2: true },
    });
    expect(done.status).toBe('done');
    const sent = resume.bodies[0].messages;
    expect(sent.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_2' });
    expect(JSON.parse((sent.at(-1) as any).content).done).toBe(true);
    const [{ n }] = await ctx.db.query<{ n: number }>('SELECT count(*)::int n FROM registrations WHERE participant_id = 15');
    expect(n).toBe(1);
  });
});
