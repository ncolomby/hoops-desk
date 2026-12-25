// The agent loop.
//
//   1. Send the conversation and the tool list to the model.
//   2. If the model answers in text, stop: that's the reply.
//   3. If it asks for tools, run them and send the results back, then go to 1.
//
// Two safeguards:
//   - Tools that change data (register, record a payment, cancel a session) are not run straight away.
//     Each is first checked in a dry run. If it would work, the loop stops and returns it as a pending
//     action with a plain-English summary; it runs only when a staff member approves it.
//   - A step limit stops a model that keeps calling tools without answering.
import type Anthropic from '@anthropic-ai/sdk';
import type { ModelClient } from './model';
import { TIME_ZONE } from './repo';
import { isWriteTool, runTool, toolSpecs, type ToolContext } from './tools';

export interface PendingAction {
  toolUseId: string;
  name: string;
  input: unknown;
  summary: string;
}

export interface TraceEvent {
  toolUseId: string;
  name: string;
  input: unknown;
  result: 'ok' | 'error' | 'declined';
  detail?: string;
}

export interface AgentResult {
  messages: Anthropic.MessageParam[];
  status: 'done' | 'needs_confirmation' | 'step_limit';
  pending: PendingAction[];
  trace: TraceEvent[];
}

/** Staff decisions on pending actions, by tool_use id: true = approve, false = decline. */
export type Decisions = Record<string, boolean>;

export function systemPrompt(now: Date): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, dateStyle: 'full' }).format(now);
  return `You are Hoops Desk, an assistant for the staff of a youth basketball program in Mississauga, Ontario.
Staff ask you about programs, schedules, players, registrations and payments, and ask you to make changes.

Today is ${today} (time zone ${TIME_ZONE}). The current season is Winter 2027 (January to March 2027).

How to work:
- Answer from the tools, never from memory or guesses. If the tools don't have it, say so.
- Look things up before acting: find ids with search_participants, search_programs or list_sessions.
- If a name matches more than one player, ask which one before doing anything with it.
- When asked to make a change, call the tool. The app shows the staff member a summary and asks them to confirm; you don't need to ask first. If they decline, don't retry unless asked.
- If a tool returns an error, explain it plainly and suggest what could work instead (another program, a smaller amount).
- Only share parent contact details when the staff member asks for them or needs them for a task.
- When asked to write a message to families, write a short, friendly draft they can send. You can't send emails yourself.
- Keep replies short. Use a list or small table when comparing several programs or players.`;
}

type ToolUse = Anthropic.ToolUseBlock;

function lastAssistantToolUses(messages: Anthropic.MessageParam[]): ToolUse[] {
  const last = messages.at(-1);
  if (!last || last.role !== 'assistant' || typeof last.content === 'string') return [];
  return last.content.filter((b): b is ToolUse => b.type === 'tool_use');
}

function resultBlock(toolUseId: string, outcome: { ok: boolean; output?: unknown; error?: string }): Anthropic.ToolResultBlockParam {
  return outcome.ok
    ? { type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(outcome.output) }
    : { type: 'tool_result', tool_use_id: toolUseId, content: outcome.error ?? 'Error', is_error: true };
}

export async function runAgent(opts: {
  model: ModelClient;
  ctx: ToolContext;
  messages: Anthropic.MessageParam[];
  decisions?: Decisions;
  maxSteps?: number;
  maxTokens?: number;
}): Promise<AgentResult> {
  const { model, ctx, decisions, maxSteps = 8, maxTokens = 1500 } = opts;
  const messages = [...opts.messages];
  const trace: TraceEvent[] = [];

  // Answers every tool call in the model's last turn. Reads always run. A write runs for real only
  // if it was approved; declined writes get a "declined" result; a write with no decision is
  // dry-run again so an impossible change comes back as an error instead of waiting for approval.
  async function answerToolUses(uses: ToolUse[], decided: Decisions): Promise<PendingAction[]> {
    const results: Anthropic.ToolResultBlockParam[] = [];
    const pending: PendingAction[] = [];
    for (const use of uses) {
      const write = isWriteTool(use.name);
      if (write && decided[use.id] === false) {
        results.push({ type: 'tool_result', tool_use_id: use.id, content: 'The staff member declined this action, so it was not done.' });
        trace.push({ toolUseId: use.id, name: use.name, input: use.input, result: 'declined' });
        continue;
      }
      const dryRun = write && decided[use.id] !== true;
      const outcome = await runTool(use.name, use.input, ctx, dryRun);
      if (dryRun && outcome.ok) {
        pending.push({ toolUseId: use.id, name: use.name, input: use.input, summary: (outcome.output as { summary: string }).summary });
        continue;
      }
      results.push(resultBlock(use.id, outcome));
      trace.push({
        toolUseId: use.id, name: use.name, input: use.input,
        result: outcome.ok ? 'ok' : 'error',
        ...(outcome.ok ? {} : { detail: outcome.error }),
      });
    }
    // Every tool call must get its result in one message, so nothing is sent while any write waits.
    if (pending.length === 0) messages.push({ role: 'user', content: results });
    return pending;
  }

  // Resuming after a confirmation: answer the tool calls the model is waiting on.
  const waiting = lastAssistantToolUses(messages);
  if (waiting.length > 0) {
    if (!decisions) throw new Error('The conversation is waiting for a decision on a pending action.');
    const stillPending = await answerToolUses(waiting, decisions);
    if (stillPending.length > 0) return { messages, status: 'needs_confirmation', pending: stillPending, trace };
  }

  for (let step = 0; step < maxSteps; step++) {
    const res = await model.create({ system: systemPrompt(ctx.now), tools: toolSpecs(), messages, max_tokens: maxTokens });
    messages.push({ role: 'assistant', content: res.content });
    if (res.stop_reason !== 'tool_use') return { messages, status: 'done', pending: [], trace };

    const uses = res.content.filter((b): b is ToolUse => b.type === 'tool_use');
    const pending = await answerToolUses(uses, {});
    if (pending.length > 0) return { messages, status: 'needs_confirmation', pending, trace };
  }
  return { messages, status: 'step_limit', pending: [], trace };
}
