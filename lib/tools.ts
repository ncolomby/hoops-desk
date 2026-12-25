// The tools the agent can call. Each one has:
//   - a description and input schema, which is all the model sees, so they say exactly when to use it
//   - a zod schema that validates the model's input before anything touches the database
//   - `write: true` if it changes data; those run only after a staff member confirms
import { z } from 'zod';
import type Anthropic from '@anthropic-ai/sdk';
import type { Db } from './db';
import * as repo from './repo';

export interface ToolContext {
  db: Db;
  now: Date;
}

interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  write: boolean;
  /** For write tools, `dryRun` checks the rules and returns { summary } without changing anything. */
  run(input: z.infer<S>, ctx: ToolContext, dryRun: boolean): Promise<unknown>;
}

const tool = <S extends z.ZodType>(t: ToolDef<S>) => t as unknown as ToolDef;

const ageGroup = z.enum(['U10', 'U12', 'U14']);
const id = z.number().int().positive();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

export const TOOLS: ToolDef[] = [
  tool({
    name: 'search_programs',
    description:
      'List the season\'s programs (weekly basketball classes) with schedule, location, price, how many are registered and spots left. Filter by age group, day of the week, or only programs with open spots.',
    schema: z.object({
      ageGroup: ageGroup.optional(),
      dayOfWeek: z.string().optional().describe('e.g. "Saturday"'),
      hasSpotsLeft: z.boolean().optional(),
    }),
    write: false,
    run: (i, { db }) => repo.searchPrograms(db, i),
  }),
  tool({
    name: 'get_program',
    description: 'Details for one program: schedule, spots left, the next few sessions and any cancelled sessions.',
    schema: z.object({ programId: id }),
    write: false,
    run: (i, { db, now }) => repo.getProgram(db, i.programId, now),
  }),
  tool({
    name: 'list_sessions',
    description:
      'List individual practice sessions (dates and times), optionally for one program and/or a date range (inclusive, local Toronto dates). Use this to find a session id before cancelling it.',
    schema: z.object({
      programId: id.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
      includeCancelled: z.boolean().optional().describe('defaults to true'),
    }),
    write: false,
    run: (i, { db }) => repo.listSessions(db, i),
  }),
  tool({
    name: 'search_participants',
    description:
      'Find players by first name, last name or full name. Returns ids, birth year, 2027 age group and parent name. Several players can share a name: if more than one matches, ask the staff member which one they mean.',
    schema: z.object({ name: z.string().min(1) }),
    write: false,
    run: (i, { db }) => repo.searchParticipants(db, i.name),
  }),
  tool({
    name: 'get_participant',
    description: "One player's details: parent contact info, the programs they're registered in, and what's paid or owing.",
    schema: z.object({ participantId: id }),
    write: false,
    run: (i, { db }) => repo.getParticipant(db, i.participantId),
  }),
  tool({
    name: 'list_unpaid',
    description: 'Registrations that are not fully paid, with amount owing and parent email. Optionally for one program.',
    schema: z.object({ programId: id.optional() }),
    write: false,
    run: (i, { db }) => repo.listUnpaid(db, i),
  }),
  tool({
    name: 'register_participant',
    description:
      'Register a player in a program. Checks age group, capacity and duplicates. Changes data: the staff member is asked to confirm before it runs.',
    schema: z.object({ participantId: id, programId: id }),
    write: true,
    run: (i, { db }, dryRun) => repo.registerParticipant(db, i, dryRun),
  }),
  tool({
    name: 'record_payment',
    description:
      'Record a payment against a registration, in cents (e.g. 9000 for $90.00). Cannot exceed what is owing. Changes data: the staff member is asked to confirm before it runs.',
    schema: z.object({ registrationId: id, amountCents: z.number().int().positive() }),
    write: true,
    run: (i, { db }, dryRun) => repo.recordPayment(db, i, dryRun),
  }),
  tool({
    name: 'cancel_session',
    description:
      'Cancel one practice session and return the families to notify. Changes data: the staff member is asked to confirm before it runs.',
    schema: z.object({ sessionId: id, reason: z.string().min(3).describe('short reason, shown to staff and families') }),
    write: true,
    run: (i, { db }, dryRun) => repo.cancelSession(db, i, dryRun),
  }),
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function isWriteTool(name: string): boolean {
  return BY_NAME.get(name)?.write ?? false;
}

/** The tool list in the shape the Claude API expects, generated from the zod schemas. */
export function toolSpecs(): Anthropic.Tool[] {
  return TOOLS.map((t) => {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(t.schema) as Record<string, unknown>;
    return { name: t.name, description: t.description, input_schema: schema as Anthropic.Tool.InputSchema };
  });
}

export type ToolOutcome = { ok: true; output: unknown } | { ok: false; error: string };

/**
 * Validates and runs one tool call. Never throws: a bad input or a broken rule comes back as an
 * error the model can read and recover from (ask for clarification, pick another program...).
 */
export async function runTool(name: string, rawInput: unknown, ctx: ToolContext, dryRun = false): Promise<ToolOutcome> {
  const t = BY_NAME.get(name);
  if (!t) return { ok: false, error: `Unknown tool "${name}".` };
  const parsed = t.schema.safeParse(rawInput);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return { ok: false, error: `Invalid input for ${name}: ${issues}` };
  }
  try {
    return { ok: true, output: await t.run(parsed.data, ctx, dryRun) };
  } catch (err) {
    if (err instanceof repo.ToolError) return { ok: false, error: err.message };
    console.error(`tool ${name} failed`, err);
    return { ok: false, error: `${name} failed because of a server error. Tell the staff member it didn't work.` };
  }
}
