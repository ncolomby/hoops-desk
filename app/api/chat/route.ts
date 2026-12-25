// POST /api/chat
// Body: { messages, decisions? }  ->  AgentResult (updated messages, status, pending actions, trace)
// The conversation is kept by the browser and sent back each time, so the server holds no session.
import type Anthropic from '@anthropic-ai/sdk';
import { NextResponse } from 'next/server';
import { runAgent, type Decisions } from '@/lib/agent';
import { getDb } from '@/lib/db';
import { modelFromEnv } from "@/lib/model";

export const runtime = 'nodejs';

export async function POST(req: Request) {
  let body: { messages?: Anthropic.MessageParam[]; decisions?: Decisions };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON.' }, { status: 400 });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0)
    return NextResponse.json({ error: 'messages must be a non-empty array.' }, { status: 400 });

  try {
    const result = await runAgent({
      model: modelFromEnv(),
      ctx: { db: await getDb(), now: new Date() },
      messages: body.messages,
      decisions: body.decisions,
    });
    for (const t of result.trace) console.log(`[tool] ${t.name} ${JSON.stringify(t.input)} -> ${t.result}${t.detail ? `: ${t.detail}` : ''}`);
    return NextResponse.json(result);
  } catch (err) {
    console.error(err);
    const message = err instanceof Error ? err.message : 'Something went wrong.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
