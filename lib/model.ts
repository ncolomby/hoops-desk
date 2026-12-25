// The one thing the agent needs from a language model, as an interface. The app picks a provider
// from MODEL_PROVIDER; tests pass a scripted fake, so the agent loop is tested without network calls.
//
//   MODEL_PROVIDER=gemini     Google Gemini through its free tier (default). Needs GEMINI_API_KEY.
//   MODEL_PROVIDER=ollama     A model running on your own computer in Ollama. Free, no key.
//   MODEL_PROVIDER=anthropic  Claude. Needs ANTHROPIC_API_KEY (paid).
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { openAICompatClient } from './openai-compat';

export interface ModelRequest {
  system: string;
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
  max_tokens: number;
}

export type ModelResponse = Pick<Anthropic.Message, 'content' | 'stop_reason'>;

export interface ModelClient {
  create(req: ModelRequest): Promise<ModelResponse>;
}

export const DEFAULTS = {
  gemini: 'gemini-3.8-flash',
  ollama: 'qwen2.5:7b',
  anthropic: 'claude-sonnet-5-5',
} as const;

export type Provider = keyof typeof DEFAULTS;

// A model call that takes longer than this fails with a clear error instead of leaving the page on
// "Working…". The client libraries' own default is 10 minutes, with silent retries.
const TIMEOUT_MS = 60_000;
const MAX_RETRIES = 1;

export function claudeClient(apiKey = process.env.ANTHROPIC_API_KEY, model = process.env.MODEL || DEFAULTS.anthropic): ModelClient {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set. Add it to .env.local, or use MODEL_PROVIDER=gemini for the free option.');
  const client = new Anthropic({ apiKey, timeout: TIMEOUT_MS, maxRetries: MAX_RETRIES });
  return {
    async create(req) {
      const res = await client.messages.create({ model, ...req });
      return { content: res.content, stop_reason: res.stop_reason };
    },
  };
}

export function geminiClient(apiKey = process.env.GEMINI_API_KEY, model = process.env.MODEL || DEFAULTS.gemini): ModelClient {
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set. Get a free key at https://aistudio.google.com/apikey and add it to .env.local.');
  const client = new OpenAI({ apiKey, baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', timeout: TIMEOUT_MS, maxRetries: MAX_RETRIES });
  // Gemini "thinks" before answering, and on the free tier long thinking makes each step slow.
  // Looking things up in a database needs little of it, so the default is "low".
  // Set REASONING_EFFORT in .env.local to none, low, medium or high, or to "default" to send nothing.
  const effort = (process.env.REASONING_EFFORT || 'low').toLowerCase();
  return openAICompatClient(client.chat.completions, model, effort === 'default' ? {} : { reasoning_effort: effort });
}

export function ollamaClient(baseURL = process.env.OLLAMA_URL || 'http://localhost:11434/v1', model = process.env.MODEL || DEFAULTS.ollama): ModelClient {
  const client = new OpenAI({ apiKey: 'ollama', baseURL, timeout: 3 * TIMEOUT_MS, maxRetries: 0 });  // Ollama ignores the key, but the client requires one; local models get more time
  return openAICompatClient(client.chat.completions, model);
}

export function modelFromEnv(): ModelClient {
  const provider = (process.env.MODEL_PROVIDER || 'gemini').toLowerCase();
  const client = provider === 'gemini' ? geminiClient() : provider === 'ollama' ? ollamaClient() : provider === 'anthropic' ? claudeClient() : null;
  if (client) return withLogging(provider, client);
  throw new Error(`MODEL_PROVIDER must be gemini, ollama or anthropic (got "${provider}").`);
}

/** Prints each model call to the terminal running the app, so a slow or failing call is visible. */
function withLogging(provider: string, client: ModelClient): ModelClient {
  const model = process.env.MODEL || DEFAULTS[provider as Provider];
  return {
    async create(req) {
      const started = Date.now();
      console.log(`[model] asking ${provider} (${model})...`);
      try {
        const res = await client.create(req);
        const calls = res.content.filter((b) => b.type === 'tool_use').map((b) => (b as { name: string }).name);
        console.log(`[model] replied in ${((Date.now() - started) / 1000).toFixed(1)}s: ${calls.length ? `wants ${calls.join(', ')}` : 'answered'}`);
        return res;
      } catch (err) {
        const e = err as { status?: number; message?: string };
        console.error(`[model] failed after ${((Date.now() - started) / 1000).toFixed(1)}s${e.status ? ` (HTTP ${e.status})` : ''}: ${e.message ?? err}`);
        throw err;
      }
    },
  };
}
