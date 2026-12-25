'use client';

// The staff chat. It shows the agent's replies, each tool call it made (click to see the input and
// result), and a confirmation card whenever the agent wants to change data.
import type Anthropic from '@anthropic-ai/sdk';
import { useEffect, useRef, useState } from 'react';
import type { AgentResult, PendingAction } from '@/lib/agent';

type Msg = Anthropic.MessageParam;

const TOOL_LABELS: Record<string, string> = {
  search_programs: 'Searched programs',
  get_program: 'Opened a program',
  list_sessions: 'Checked the session schedule',
  search_participants: 'Searched players',
  get_participant: 'Opened a player',
  list_unpaid: 'Checked unpaid registrations',
  register_participant: 'Registration',
  record_payment: 'Payment',
  cancel_session: 'Session cancellation',
};

const EXAMPLES = [
  'Which U12 programs still have spots?',
  'Who still owes money for U14 Competitive Prep?',
  'Register Maya Chen in U12 Skills & Drills',
  "The Westside gym is closed on Saturday Jan 30. Cancel that morning's U10 session and draft a note to parents.",
];

function blocks(m: Msg) {
  return typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content;
}

export default function Home() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [pending, setPending] = useState<PendingAction[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // A block body on purpose: newer browsers return a Promise from scrollIntoView, and an effect
    // must return nothing or a cleanup function.
    bottom.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, pending, busy]);

  // Results of every tool call, by tool_use id, so each step can show what came back.
  const results = new Map<string, Anthropic.ToolResultBlockParam>();
  for (const m of messages)
    if (m.role === 'user' && typeof m.content !== 'string')
      for (const b of m.content) if (b.type === 'tool_result') results.set(b.tool_use_id, b);

  async function send(body: { messages: Msg[]; decisions?: Record<string, boolean> }) {
    setBusy(true);
    setError(null);
    // Each model call times out after 60s on the server; this stops the page waiting forever if
    // something else hangs.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 150_000);
    try {
      const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: abort.signal });
      const data = (await res.json()) as AgentResult & { error?: string };
      if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
      setMessages(data.messages);
      setPending(data.pending);
      if (data.status === 'step_limit') setError('The assistant took too many steps without answering. Try asking more specifically.');
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      setError(aborted ? 'No reply after 2.5 minutes. Check the terminal running npm run dev for errors.' : e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  }

  function ask(text: string) {
    const t = text.trim();
    if (!t || busy || pending.length) return;
    setInput('');
    const next: Msg[] = [...messages, { role: 'user', content: t }];
    setMessages(next);
    void send({ messages: next });
  }

  function decide(approve: boolean) {
    void send({ messages, decisions: Object.fromEntries(pending.map((p) => [p.toolUseId, approve])) });
  }

  return (
    <main className="shell">
      <header className="top">
        <div className="ball" aria-hidden />
        <div>
          <h1>Hoops Desk</h1>
          <p>Ask about programs, schedules, players and payments. Changes always wait for your OK.</p>
        </div>
      </header>

      <section className="log" aria-live="polite">
        {messages.length === 0 && (
          <div className="empty">
            <p>Try one of these:</p>
            {EXAMPLES.map((e) => (
              <button key={e} className="example" onClick={() => ask(e)}>{e}</button>
            ))}
          </div>
        )}

        {messages.map((m, i) =>
          blocks(m).map((b, j) => {
            const key = `${i}-${j}`;
            if (b.type === 'text' && b.text.trim())
              return <div key={key} className={`bubble ${m.role}`}>{b.text}</div>;
            if (b.type === 'tool_use') {
              const r = results.get(b.id);
              const state = !r ? 'waiting' : r.is_error ? 'error' : String(r.content).startsWith('The staff member declined') ? 'declined' : 'ok';
              return (
                <details key={key} className={`step ${state}`}>
                  <summary>
                    <span className="dot" />
                    {TOOL_LABELS[b.name] ?? b.name}
                    {state === 'error' && ' (failed)'}
                    {state === 'declined' && ' (declined)'}
                    {state === 'waiting' && ' (waiting for you)'}
                  </summary>
                  <pre>{JSON.stringify(b.input, null, 2)}</pre>
                  {r && <pre>{pretty(String(r.content))}</pre>}
                </details>
              );
            }
            return null;
          }),
        )}

        {pending.length > 0 && (
          <div className="confirm" role="group" aria-label="Confirm change">
            <strong>Confirm {pending.length === 1 ? 'this change' : `these ${pending.length} changes`}</strong>
            <ul>{pending.map((p) => <li key={p.toolUseId}>{p.summary}</li>)}</ul>
            <div className="actions">
              <button className="yes" disabled={busy} onClick={() => decide(true)}>Confirm</button>
              <button className="no" disabled={busy} onClick={() => decide(false)}>Cancel</button>
            </div>
          </div>
        )}

        {busy && <div className="thinking">Working…</div>}
        {error && <div className="error">{error}</div>}
        <div ref={bottom} />
      </section>

      <form className="composer" onSubmit={(e) => { e.preventDefault(); ask(input); }}>
        <input
          id="question"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={pending.length ? 'Confirm or cancel the change above first' : 'Ask Hoops Desk…'}
          disabled={busy || pending.length > 0}
          autoComplete="off"
        />
        <button type="submit" disabled={busy || pending.length > 0 || !input.trim()}>Send</button>
      </form>
      <p className="note">Sample data only: every player and parent is invented.</p>
    </main>
  );
}

function pretty(s: string) {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}
