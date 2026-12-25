// Every database read and write the agent can trigger, with the program's business rules.
// Functions return plain objects shaped for the model to read: names and labels, not just ids.
import type { Db } from './db';

export const TIME_ZONE = 'America/Toronto';

/** A rule the request breaks (full program, wrong age group...). The model sees the message and can explain it. */
export class ToolError extends Error {}

export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function timeLabel(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Age groups go by age on December 31 of the season year: U10 = 8-9, U12 = 10-11, U14 = 12-13. */
export function ageGroupFor(birthYear: number, seasonYear: number): 'U10' | 'U12' | 'U14' | null {
  const age = seasonYear - birthYear;
  if (age === 8 || age === 9) return 'U10';
  if (age === 10 || age === 11) return 'U12';
  if (age === 12 || age === 13) return 'U14';
  return null;
}

const SEASON_YEAR = 2027;

interface ProgramRow {
  id: number; name: string; age_group: string; season: string; season_year: number; day_of_week: string;
  start_time: string; location: string; capacity: number; price_cents: number; registered: number;
}

const PROGRAM_SELECT = `
  SELECT p.*, (SELECT count(*)::int FROM registrations r WHERE r.program_id = p.id) AS registered
  FROM programs p`;

function programView(p: ProgramRow) {
  return {
    programId: p.id,
    name: p.name,
    ageGroup: p.age_group,
    season: p.season,
    schedule: `${p.day_of_week}s at ${timeLabel(p.start_time)}`,
    location: p.location,
    registered: p.registered,
    capacity: p.capacity,
    spotsLeft: Math.max(0, p.capacity - p.registered),
    price: money(p.price_cents),
  };
}

async function programRow(db: Db, programId: number): Promise<ProgramRow> {
  const [p] = await db.query<ProgramRow>(`${PROGRAM_SELECT} WHERE p.id = $1`, [programId]);
  if (!p) throw new ToolError(`No program with id ${programId}. Use search_programs to find the right id.`);
  return p;
}

export async function searchPrograms(db: Db, f: { ageGroup?: string; dayOfWeek?: string; hasSpotsLeft?: boolean }) {
  const rows = await db.query<ProgramRow>(
    `${PROGRAM_SELECT}
     WHERE ($1::text IS NULL OR p.age_group = $1)
       AND ($2::text IS NULL OR lower(p.day_of_week) = lower($2))
     ORDER BY p.age_group, p.id`,
    [f.ageGroup ?? null, f.dayOfWeek ?? null],
  );
  return rows.map(programView).filter((p) => !f.hasSpotsLeft || p.spotsLeft > 0);
}

const SESSION_SELECT = `
  SELECT s.id, s.program_id, p.name AS program_name, p.location, s.cancelled, s.cancel_reason, s.starts_at,
         to_char(s.starts_at AT TIME ZONE '${TIME_ZONE}', 'Dy Mon FMDD, YYYY') AS date_label,
         to_char(s.starts_at AT TIME ZONE '${TIME_ZONE}', 'FMHH12:MI AM') AS time_label,
         (s.starts_at AT TIME ZONE '${TIME_ZONE}')::date::text AS local_date
  FROM sessions s JOIN programs p ON p.id = s.program_id`;

interface SessionRow {
  id: number; program_id: number; program_name: string; location: string; cancelled: boolean;
  cancel_reason: string | null; date_label: string; time_label: string; local_date: string;
}

const sessionView = (s: SessionRow) => ({
  sessionId: s.id,
  programId: s.program_id,
  program: s.program_name,
  date: s.date_label,
  isoDate: s.local_date,
  time: s.time_label,
  location: s.location,
  cancelled: s.cancelled,
  ...(s.cancel_reason ? { cancelReason: s.cancel_reason } : {}),
});

export async function getProgram(db: Db, programId: number, now: Date) {
  const p = await programRow(db, programId);
  const upcoming = await db.query<SessionRow>(
    `${SESSION_SELECT} WHERE s.program_id = $1 AND s.starts_at >= $2 ORDER BY s.starts_at LIMIT 4`,
    [programId, now.toISOString()],
  );
  const cancelled = await db.query<SessionRow>(`${SESSION_SELECT} WHERE s.program_id = $1 AND s.cancelled ORDER BY s.starts_at`, [programId]);
  const [{ first, last }] = await db.query<{ first: string; last: string }>(
    `SELECT to_char(min(starts_at) AT TIME ZONE '${TIME_ZONE}', 'Mon FMDD') AS first,
            to_char(max(starts_at) AT TIME ZONE '${TIME_ZONE}', 'Mon FMDD, YYYY') AS last
     FROM sessions WHERE program_id = $1`,
    [programId],
  );
  return {
    ...programView(p),
    runs: first ? `${first} to ${last}` : 'no sessions scheduled',
    upcomingSessions: upcoming.map(sessionView),
    cancelledSessions: cancelled.map(sessionView),
  };
}

export async function listSessions(db: Db, f: { programId?: number; from?: string; to?: string; includeCancelled?: boolean }) {
  const rows = await db.query<SessionRow>(
    `${SESSION_SELECT}
     WHERE ($1::int IS NULL OR s.program_id = $1)
       AND ($2::date IS NULL OR (s.starts_at AT TIME ZONE '${TIME_ZONE}')::date >= $2::date)
       AND ($3::date IS NULL OR (s.starts_at AT TIME ZONE '${TIME_ZONE}')::date <= $3::date)
       AND ($4::boolean OR NOT s.cancelled)
     ORDER BY s.starts_at
     LIMIT 60`,
    [f.programId ?? null, f.from ?? null, f.to ?? null, f.includeCancelled ?? true],
  );
  return rows.map(sessionView);
}

export async function searchParticipants(db: Db, name: string) {
  // Match the start of a first, last or full name: "liam" finds Liam Patel but not Jayden Williams.
  const q = `${name.trim().toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await db.query<{ id: number; first_name: string; last_name: string; birth_year: number; parent_name: string }>(
    `SELECT id, first_name, last_name, birth_year, parent_name FROM participants
     WHERE lower(first_name || ' ' || last_name) LIKE $1 OR lower(last_name) LIKE $1 OR lower(first_name) LIKE $1
     ORDER BY last_name, first_name LIMIT 20`,
    [q],
  );
  return rows.map((r) => ({
    participantId: r.id,
    name: `${r.first_name} ${r.last_name}`,
    birthYear: r.birth_year,
    ageGroup2027: ageGroupFor(r.birth_year, SEASON_YEAR) ?? 'outside U10-U14',
    parent: r.parent_name,
  }));
}

interface ParticipantRow {
  id: number; first_name: string; last_name: string; birth_year: number;
  parent_name: string; parent_email: string; parent_phone: string;
}

async function participantRow(db: Db, id: number): Promise<ParticipantRow> {
  const [p] = await db.query<ParticipantRow>('SELECT * FROM participants WHERE id = $1', [id]);
  if (!p) throw new ToolError(`No participant with id ${id}. Use search_participants to find the right id.`);
  return p;
}

export async function getParticipant(db: Db, participantId: number) {
  const p = await participantRow(db, participantId);
  const regs = await db.query<{ id: number; program_id: number; name: string; paid_cents: number; price_cents: number }>(
    `SELECT r.id, r.program_id, pr.name, r.paid_cents, pr.price_cents
     FROM registrations r JOIN programs pr ON pr.id = r.program_id WHERE r.participant_id = $1 ORDER BY pr.id`,
    [participantId],
  );
  return {
    participantId: p.id,
    name: `${p.first_name} ${p.last_name}`,
    birthYear: p.birth_year,
    ageGroup2027: ageGroupFor(p.birth_year, SEASON_YEAR) ?? 'outside U10-U14',
    parent: { name: p.parent_name, email: p.parent_email, phone: p.parent_phone },
    registrations: regs.map((r) => ({
      registrationId: r.id,
      programId: r.program_id,
      program: r.name,
      paid: money(r.paid_cents),
      owing: money(r.price_cents - r.paid_cents),
    })),
  };
}

export async function listUnpaid(db: Db, f: { programId?: number }) {
  const rows = await db.query<{
    id: number; first_name: string; last_name: string; name: string; paid_cents: number; price_cents: number;
    parent_name: string; parent_email: string;
  }>(
    `SELECT r.id, pa.first_name, pa.last_name, pr.name, r.paid_cents, pr.price_cents, pa.parent_name, pa.parent_email
     FROM registrations r
     JOIN participants pa ON pa.id = r.participant_id
     JOIN programs pr ON pr.id = r.program_id
     WHERE r.paid_cents < pr.price_cents AND ($1::int IS NULL OR pr.id = $1)
     ORDER BY pr.id, pa.last_name, pa.first_name`,
    [f.programId ?? null],
  );
  const owing = rows.reduce((sum, r) => sum + r.price_cents - r.paid_cents, 0);
  return {
    count: rows.length,
    totalOwing: money(owing),
    registrations: rows.map((r) => ({
      registrationId: r.id,
      participant: `${r.first_name} ${r.last_name}`,
      program: r.name,
      paid: money(r.paid_cents),
      owing: money(r.price_cents - r.paid_cents),
      parent: r.parent_name,
      parentEmail: r.parent_email,
    })),
  };
}

// ---- Writes. Each takes `dryRun`: with true it checks every rule and describes what would happen,
// so staff confirm a change that is known to work; with false it makes the change.

export async function registerParticipant(db: Db, input: { participantId: number; programId: number }, dryRun: boolean) {
  return db.transaction(async (tx) => {
    // Lock the program row so two staff registering at once can't both take the last spot.
    await tx.query('SELECT id FROM programs WHERE id = $1 FOR UPDATE', [input.programId]);
    const program = await programRow(tx, input.programId);
    const kid = await participantRow(tx, input.participantId);
    const name = `${kid.first_name} ${kid.last_name}`;
    const group = ageGroupFor(kid.birth_year, program.season_year);
    if (group !== program.age_group)
      throw new ToolError(`${name} (born ${kid.birth_year}) is ${group ?? 'outside U10-U14'} for ${program.season}, so can't join ${program.name} (${program.age_group}).`);
    const [dup] = await tx.query('SELECT id FROM registrations WHERE participant_id = $1 AND program_id = $2', [kid.id, program.id]);
    if (dup) throw new ToolError(`${name} is already registered in ${program.name}.`);
    if (program.registered >= program.capacity)
      throw new ToolError(`${program.name} is full (${program.registered} of ${program.capacity}).`);

    const summary = `Register ${name} (born ${kid.birth_year}) in ${program.name}, ${program.day_of_week}s at ${timeLabel(program.start_time)}. Fee ${money(program.price_cents)}, ${program.capacity - program.registered - 1} spots left after this.`;
    if (dryRun) return { summary };
    const [reg] = await tx.query<{ id: number }>(
      'INSERT INTO registrations (participant_id, program_id) VALUES ($1, $2) RETURNING id',
      [kid.id, program.id],
    );
    return { done: true, registrationId: reg.id, summary, amountOwing: money(program.price_cents), parentEmail: kid.parent_email };
  });
}

export async function recordPayment(db: Db, input: { registrationId: number; amountCents: number }, dryRun: boolean) {
  return db.transaction(async (tx) => {
    const [r] = await tx.query<{ id: number; paid_cents: number; price_cents: number; kid: string; program: string }>(
      `SELECT r.id, r.paid_cents, pr.price_cents, pa.first_name || ' ' || pa.last_name AS kid, pr.name AS program
       FROM registrations r JOIN programs pr ON pr.id = r.program_id JOIN participants pa ON pa.id = r.participant_id
       WHERE r.id = $1 FOR UPDATE OF r`,
      [input.registrationId],
    );
    if (!r) throw new ToolError(`No registration with id ${input.registrationId}.`);
    const owing = r.price_cents - r.paid_cents;
    if (owing === 0) throw new ToolError(`${r.kid}'s ${r.program} registration is already paid in full.`);
    if (input.amountCents > owing)
      throw new ToolError(`That's more than the ${money(owing)} still owing for ${r.kid} in ${r.program}.`);
    const after = owing - input.amountCents;
    const summary = `Record a ${money(input.amountCents)} payment for ${r.kid} in ${r.program}. ${after === 0 ? 'That pays it in full.' : `${money(after)} will still be owing.`}`;
    if (dryRun) return { summary };
    await tx.query('UPDATE registrations SET paid_cents = paid_cents + $2 WHERE id = $1', [r.id, input.amountCents]);
    return { done: true, summary, stillOwing: money(after) };
  });
}

export async function cancelSession(db: Db, input: { sessionId: number; reason: string }, dryRun: boolean) {
  return db.transaction(async (tx) => {
    const [s] = await tx.query<SessionRow>(`${SESSION_SELECT} WHERE s.id = $1`, [input.sessionId]);
    if (!s) throw new ToolError(`No session with id ${input.sessionId}. Use list_sessions to find it.`);
    if (s.cancelled) throw new ToolError(`That ${s.program_name} session on ${s.date_label} is already cancelled.`);
    const families = await tx.query<{ kid: string; parent_name: string; parent_email: string }>(
      `SELECT pa.first_name || ' ' || pa.last_name AS kid, pa.parent_name, pa.parent_email
       FROM registrations r JOIN participants pa ON pa.id = r.participant_id WHERE r.program_id = $1 ORDER BY pa.last_name`,
      [s.program_id],
    );
    const summary = `Cancel ${s.program_name} on ${s.date_label} at ${s.time_label} (${input.reason}). ${families.length} families are registered.`;
    if (dryRun) return { summary };
    await tx.query('UPDATE sessions SET cancelled = true, cancel_reason = $2 WHERE id = $1', [s.id, input.reason]);
    return {
      done: true,
      summary,
      familiesToNotify: families.map((f) => ({ participant: f.kid, parent: f.parent_name, email: f.parent_email })),
    };
  });
}
