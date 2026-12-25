// Runs the agent on any model served through the OpenAI chat-completions format: Google Gemini (free
// tier) or a local model in Ollama. The rest of the app keeps one conversation format (Claude's
// content blocks), and this file translates to and from the OpenAI format at the edge.
//
// Conversation format          OpenAI format
//   system prompt         ->   { role: 'system' }
//   user text             ->   { role: 'user', content }
//   assistant text        ->   { role: 'assistant', content }
//   assistant tool_use    ->   { role: 'assistant', tool_calls: [{ id, function: { name, arguments } }] }
//   user tool_result      ->   { role: 'tool', tool_call_id, content }
//
// Gemini 3 attaches hidden reasoning data ("thought signatures") to its tool calls and expects it back
// unchanged on the next request. Each tool_use block therefore keeps the raw tool call it came from
// (`_raw`), and the raw call is what gets sent back.
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { ModelClient, ModelRequest, ModelResponse } from './model';

type OAMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type OAToolCall = OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall;

/** A tool_use block that remembers the provider's raw tool call. */
type ToolUseWithRaw = Anthropic.ToolUseBlockParam & { _raw?: OAToolCall };
/** Extra fields on the provider's assistant message (besides role/content/tool_calls), kept on its first block. */
type WithExtra = { _extra?: Record<string, unknown> };

const textOf = (content: Anthropic.ToolResultBlockParam['content']): string =>
  typeof content === 'string' ? content : (content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('');

export function toOpenAIMessages(system: string, messages: Anthropic.MessageParam[]): OAMessage[] {
  const out: OAMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content } as OAMessage);
      continue;
    }
    if (m.role === 'user') {
      // Tool results become one "tool" message each; any text in the same turn becomes a user message.
      const text: string[] = [];
      for (const b of m.content) {
        if (b.type === 'tool_result') {
          const body = textOf(b.content);
          out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${body}` : body });
        } else if (b.type === 'text') text.push(b.text);
      }
      if (text.length) out.push({ role: 'user', content: text.join('\n') });
      continue;
    }
    // Assistant turn: text plus tool calls, rebuilt from the raw provider data when it is available.
    const parts = m.content as Anthropic.ContentBlockParam[];
    const text = parts.filter((b) => b.type === 'text').map((b) => (b as Anthropic.TextBlockParam).text).join('\n');
    const calls: OAToolCall[] = parts
      .filter((b) => b.type === 'tool_use')
      .map((b) => {
        const u = b as ToolUseWithRaw;
        return u._raw ?? { id: u.id, type: 'function', function: { name: u.name, arguments: JSON.stringify(u.input ?? {}) } };
      });
    const extra = (m.content[0] as WithExtra | undefined)?._extra ?? {};
    out.push({
      ...extra,
      role: 'assistant',
      content: text || null,
      ...(calls.length ? { tool_calls: calls } : {}),
    } as OAMessage);
  }
  return out;
}

/**
 * Gemini accepts only part of JSON Schema in tool definitions, so tool schemas are reduced to the
 * common core: type, description, properties, required, enum, items, minimum, maximum.
 * The app still validates every input with the full zod schema before it runs (lib/tools.ts).
 */
export function simplifySchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(simplifySchema);
  if (!schema || typeof schema !== 'object') return schema;
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['type', 'description', 'enum', 'required']) if (s[key] !== undefined) out[key] = s[key];
  if (s.properties && typeof s.properties === 'object')
    out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, simplifySchema(v)]));
  if (s.items) out.items = simplifySchema(s.items);
  const small = (n: unknown): n is number => typeof n === 'number' && Math.abs(n) < 1e12;
  if (small(s.minimum)) out.minimum = s.minimum;
  if (small(s.maximum)) out.maximum = s.maximum;
  if (small(s.exclusiveMinimum)) out.minimum = s.type === 'integer' ? s.exclusiveMinimum + 1 : s.exclusiveMinimum;
  return out;
}

export function toOpenAITools(tools: Anthropic.Tool[]): OpenAI.Chat.Completions.ChatCompletionFunctionTool[] {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description ?? '', parameters: simplifySchema(t.input_schema) as Record<string, unknown> },
  }));
}

let fallbackId = 0;

export function fromOpenAIResponse(res: OpenAI.Chat.Completions.ChatCompletion): ModelResponse {
  const choice = res.choices[0];
  if (!choice) throw new Error('The model returned no answer.');
  const { role: _role, content: text, tool_calls, refusal: _refusal, ...extra } = choice.message as unknown as Record<string, unknown> & {
    content: string | null;
    tool_calls?: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[];
  };
  const blocks: Array<(Anthropic.TextBlock | (Anthropic.ToolUseBlock & { _raw: OAToolCall })) & WithExtra> = [];
  if (text) blocks.push({ type: 'text', text, citations: null });
  for (const call of tool_calls ?? []) {
    if (call.type !== 'function') continue;
    const raw: OAToolCall = { ...call, id: call.id || `call_${Date.now()}_${++fallbackId}` };
    let input: unknown;
    try {
      input = raw.function.arguments ? JSON.parse(raw.function.arguments) : {};
    } catch {
      input = { _unparseable_arguments: raw.function.arguments };  // fails validation, and the model sees why
    }
    blocks.push({ type: 'tool_use', id: raw.id, name: raw.function.name, input, _raw: raw } as Anthropic.ToolUseBlock & { _raw: OAToolCall });
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '', citations: null });
  const extras = Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== null && v !== undefined));
  if (Object.keys(extras).length) blocks[0]._extra = extras;

  const hasCalls = blocks.some((b) => b.type === 'tool_use');
  const stop: ModelResponse['stop_reason'] = hasCalls ? 'tool_use' : choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn';
  return { content: blocks as Anthropic.ContentBlock[], stop_reason: stop };
}

/** The part of the OpenAI client the adapter uses, so tests can pass a fake. */
export interface ChatCompletionsApi {
  create(body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming): Promise<OpenAI.Chat.Completions.ChatCompletion>;
}

/** `extra` adds provider-specific settings to every request, such as Gemini's reasoning_effort. */
export function openAICompatClient(api: ChatCompletionsApi, model: string, extra: Record<string, unknown> = {}): ModelClient {
  return {
    async create(req: ModelRequest) {
      const res = await api.create({
        ...extra,
        model,
        messages: toOpenAIMessages(req.system, req.messages),
        tools: toOpenAITools(req.tools),
        tool_choice: 'auto',
        // No max_tokens: Gemini's thinking models count hidden reasoning against it, and a low cap
        // can cut an answer off. The provider's default is used instead.
      });
      return fromOpenAIResponse(res);
    },
  };
}
