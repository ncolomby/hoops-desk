# Hoops Desk

An AI agent for the staff of a youth basketball program. Staff ask questions and make changes in plain English. The agent answers by calling database tools through an AI model's tool calling (Google Gemini on its free tier by default, or Claude, or a local model), and any change waits for a staff member to confirm it.

> "Which U12 programs still have spots?"
> "Who still owes money for U14 Competitive Prep?"
> "Register Maya Chen in U12 Skills & Drills"
> "The Westside gym is closed Saturday Jan 30. Cancel that morning's U10 session and draft a note to parents."

Built with **Next.js 15, TypeScript, the Gemini and Claude APIs (tool calling), Postgres/Supabase, zod and Vitest**.

## How the agent works

```
staff question
   │
   ▼
AI model (with 9 tool definitions) ──► wants a tool?
   ▲                                   │
   │                         read tool │ write tool
   │                                   │
   │                   run it ◄────────┤────────► dry run: check every rule
   │                     │                         │
   └── tool result ◄─────┘          fails ─► error back to the model
                                    passes ─► "Confirm this change?" card
                                                 │
                                    Confirm ─► run it for real ─► result back to the model
                                    Cancel  ─► "declined" back to the model
```

- **The loop** (`lib/agent.ts`): send the conversation and tool list to the model, run any tools it asks for, send the results back, and repeat until it answers in text. A step limit (8) stops runaway loops.
- **Tools** (`lib/tools.ts`): 6 reads and 3 writes.
  - Reads: search programs, program details, session schedule, search players, player details, unpaid registrations.
  - Writes: register a player, record a payment, cancel a session.
  - Each tool has a zod schema, used for two things: generating the JSON schema the model sees, and validating the model's input before anything touches the database.
- **Errors are information, not crashes.** A bad input, an unknown id or a broken rule ("U14 Shooting Clinic is full (12 of 12)") goes back to the model as a `tool_result` with `is_error`, so it can explain the problem or try something else.
- **Confirm before writing.** A write tool is first run as a dry run that checks every rule:
  - **Registering:** the player must be in the right age group for the season, the program must have space, and they can't already be registered.
  - **Paying:** the payment can't be more than is owing.
  - **Cancelling:** the session can't already be cancelled.

  If the dry run passes, the loop stops and the UI shows a plain-English summary with Confirm and Cancel buttons. Nothing changes until staff confirm. An impossible change is never shown for confirmation: its error goes straight back to the model.
- **Business rules live in the database layer** (`lib/repo.ts`), in transactions with row locks, so two staff can't both take the last spot in a program.
- **The model is behind an interface** (`lib/model.ts`), chosen with `MODEL_PROVIDER`:
  - `gemini` (default): Google Gemini on its free tier, through Gemini's OpenAI-compatible endpoint.
  - `ollama`: a model running on your own computer, free and offline.
  - `anthropic`: Claude, through its native API (paid).

  `lib/openai-compat.ts` translates the conversation to and from the OpenAI chat format for Gemini and Ollama. It keeps each raw tool call, including the "thought signature" Gemini 3 attaches, and sends it back unchanged on the next request. The tests use a scripted fake model, so the loop is tested without network calls.

## Database

The schema (`lib/schema.ts`) has programs, sessions, participants and registrations. It runs unchanged on:

- **Supabase:** set `DATABASE_URL` to your project's Postgres connection string.
- **PGlite**, which is real Postgres compiled to WebAssembly. It's used automatically when `DATABASE_URL` is empty, stored in `./.pglite`. It's also used in the tests.

An empty database is filled with sample data for a Winter 2027 season: 6 programs, 60 sessions, 46 players. **Every name, email and phone number is invented** (emails use `example.com`, phones use 555-01xx). Times are stored as `timestamptz` and shown in Toronto time, including the daylight-saving change on March 14.

## Run it

Needs Node.js 20 or newer.

```
npm install
cp .env.example .env.local     # then paste a free Gemini key from https://aistudio.google.com/apikey
npm run models                 # checks the key and lists the model names it can use
npm run dev                    # http://localhost:3000
```

To use Claude instead, set `MODEL_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`. For a local model, install Ollama, run `ollama pull qwen2.5:7b`, and set `MODEL_PROVIDER=ollama`. Set `MODEL` to use a model other than the default.

```
npm test            # 33 tests: tools against real Postgres, the agent loop and the Gemini/Ollama adapter with scripted models
npm run typecheck
npm run build
```

## Tests

- `tests/tools.test.ts` runs every tool against a fresh in-memory Postgres with the sample data. It covers:
  - capacity, age groups, duplicates, overpayment and double cancellation
  - time zones and the daylight-saving change
  - name search ("liam" finds Liam Patel and Liam Nguyen, not Jayden Williams)
  - readable validation errors
- `tests/openai-compat.test.ts` checks the Gemini/Ollama adapter: converting messages both ways, keeping thought signatures, simplifying tool schemas for Gemini, and a full lookup, confirm and approve run through a fake chat-completions API.
- `tests/agent.test.ts` drives the loop with scripted model turns. It covers:
  - plain answers, and single or parallel tool calls
  - error recovery
  - pausing for confirmation, then approving or declining
  - writes that break a rule never reaching the confirm step
  - refusing to resume without a decision
  - the step limit

## Limitations

- **No sign-in.** This is a demo of an internal tool. A real deployment would sit behind staff login.
- **The browser keeps the conversation** and sends it with each request, so the server holds no sessions. In production I'd store conversations on the server, so a client couldn't edit the history it sends back.
- **No real emails.** The agent drafts messages to families but can't send them. Sending would be another write tool behind the same confirmation step.
- **Not yet tested against a live model.** The tests use scripted models. Run it with your own key and try the example questions above before relying on it.
- **Free tiers have limits.** Gemini's free tier caps requests per minute and per day, and Google may use free-tier prompts to improve its products, which is one more reason the data here is invented.

## How it was built

Built with Claude Code as an AI coding agent.
