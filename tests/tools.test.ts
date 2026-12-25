// The tools against a real Postgres (PGlite in memory) loaded with the sample data.
import { beforeEach, describe, expect, test } from 'vitest';
import { createPgliteDb, prepare, type Db } from '@/lib/db';
import { ageGroupFor, timeLabel } from '@/lib/repo';
import { runTool, toolSpecs, type ToolContext } from '@/lib/tools';

let ctx: ToolContext;
const now = new Date('2027-01-20T12:00:00-05:00');

beforeEach(async () => {
  const db: Db = await createPgliteDb();
  await prepare(db);
  ctx = { db, now };
});

async function ok<T = any>(name: string, input: unknown, dryRun = false): Promise<T> {
  const r = await runTool(name, input, ctx, dryRun);
  if (!r.ok) throw new Error(`${name} failed: ${r.error}`);
  return r.output as T;
}
async function err(name: string, input: unknown, dryRun = false): Promise<string> {
  const r = await runTool(name, input, ctx, dryRun);
  if (r.ok) throw new Error(`${name} should have failed`);
  return r.error;
}

describe('helpers', () => {
  test('age groups go by age on Dec 31 of the season year', () => {
    expect(ageGroupFor(2018, 2027)).toBe('U10');
    expect(ageGroupFor(2017, 2027)).toBe('U12');
    expect(ageGroupFor(2014, 2027)).toBe('U14');
    expect(ageGroupFor(2012, 2027)).toBeNull();
  });
  test('time labels', () => {
    expect(timeLabel('09:00')).toBe('9:00 AM');
    expect(timeLabel('18:00')).toBe('6:00 PM');
    expect(timeLabel('12:30')).toBe('12:30 PM');
  });
  test('every tool has a JSON schema for the model', () => {
    const specs = toolSpecs();
    expect(specs).toHaveLength(9);
    for (const s of specs) {
      expect(s.input_schema.type).toBe('object');
      expect(s.description!.length).toBeGreaterThan(30);
    }
  });
});

describe('reads', () => {
  test('search_programs filters and counts spots', async () => {
    const u12 = await ok('search_programs', { ageGroup: 'U12' });
    expect(u12.map((p: any) => p.name)).toEqual(['U12 Skills & Drills', 'U12 Game Play']);
    expect(u12[0].spotsLeft).toBe(1);
    const u14Open = await ok('search_programs', { ageGroup: 'U14', hasSpotsLeft: true });
    expect(u14Open.map((p: any) => p.name)).toEqual(['U14 Competitive Prep']);  // the clinic is full
  });

  test('get_program shows upcoming sessions in Toronto time', async () => {
    const p = await ok('get_program', { programId: 3 });
    expect(p.schedule).toBe('Tuesdays at 6:00 PM');
    expect(p.upcomingSessions[0].date).toBe('Tue Jan 26, 2027');
    expect(p.upcomingSessions[0].time).toBe('6:00 PM');
    expect(p.runs).toBe('Jan 12 to Mar 16, 2027');
  });

  test('list_sessions by local date range, across the DST change', async () => {
    const s = await ok('list_sessions', { from: '2027-03-13', to: '2027-03-14' });
    expect(s.map((x: any) => `${x.program} ${x.time}`)).toEqual([
      'U10 Fundamentals (Saturday) 9:00 AM', 'U12 Game Play 11:00 AM', 'U10 Fundamentals (Sunday) 10:00 AM', 'U14 Shooting Clinic 1:00 PM',
    ]);
  });

  test('search_participants finds shared first names', async () => {
    const liams = await ok('search_participants', { name: 'liam' });
    expect(liams.map((p: any) => p.name)).toEqual(['Liam Nguyen', 'Liam Patel']);  // not Jayden Williams
    expect((await ok('search_participants', { name: 'chen' })).map((p: any) => p.name)).toEqual(['Ethan Chen', 'Maya Chen']);
    expect((await ok('search_participants', { name: '100%' }))).toEqual([]);  // % is matched literally
  });

  test('get_participant includes contact and balances', async () => {
    const p = await ok('get_participant', { participantId: 15 });  // Maya Chen
    expect(p.name).toBe('Maya Chen');
    expect(p.parent.email).toBe('grace.chen@example.com');
    expect(p.registrations).toEqual([]);
  });

  test('list_unpaid adds up what is owed', async () => {
    const u = await ok('list_unpaid', {});
    expect(u.count).toBeGreaterThan(0);
    const total = u.registrations.reduce((s: number, r: any) => s + Number(r.owing.slice(1)), 0);
    expect(u.totalOwing).toBe(`$${total.toFixed(2)}`);
  });
});

describe('writes', () => {
  test('a dry run checks the rules and changes nothing', async () => {
    const preview = await ok('register_participant', { participantId: 15, programId: 3 }, true);
    expect(preview.summary).toMatch(/^Register Maya Chen \(born 2016\) in U12 Skills & Drills/);
    expect(preview.summary).toMatch(/0 spots left after this/);
    expect((await ok('get_participant', { participantId: 15 })).registrations).toEqual([]);
  });

  test('register_participant fills the last spot, then the program is full', async () => {
    const done = await ok('register_participant', { participantId: 15, programId: 3 });
    expect(done.done).toBe(true);
    const p = await ok('get_program', { programId: 3 });
    expect(p.spotsLeft).toBe(0);
    expect(await err('register_participant', { participantId: 15, programId: 3 })).toMatch(/already registered/);
  });

  test('register_participant refuses the wrong age group and full programs', async () => {
    expect(await err('register_participant', { participantId: 1, programId: 3 })).toMatch(/U10 for Winter 2027, so can't join U12/);
    expect(await err('register_participant', { participantId: 40, programId: 6 })).toMatch(/full \(12 of 12\)/);
  });

  test('record_payment cannot overpay', async () => {
    const unpaid = await ok('list_unpaid', {});
    const r = unpaid.registrations[0];
    const owingCents = Math.round(Number(r.owing.slice(1)) * 100);
    expect(await err('record_payment', { registrationId: r.registrationId, amountCents: owingCents + 1 })).toMatch(/more than/);
    const done = await ok('record_payment', { registrationId: r.registrationId, amountCents: owingCents });
    expect(done.stillOwing).toBe('$0.00');
    expect(await err('record_payment', { registrationId: r.registrationId, amountCents: 100 })).toMatch(/already paid in full/);
  });

  test('cancel_session returns the families to notify and can only happen once', async () => {
    const [first] = await ok('list_sessions', { programId: 6, from: '2027-01-24', to: '2027-01-24' });
    const done = await ok('cancel_session', { sessionId: first.sessionId, reason: 'gym closed for repairs' });
    expect(done.familiesToNotify).toHaveLength(12);
    const again = await ok('list_sessions', { programId: 6, from: '2027-01-24', to: '2027-01-24' });
    expect(again[0].cancelled).toBe(true);
    expect(await err('cancel_session', { sessionId: first.sessionId, reason: 'again' })).toMatch(/already cancelled/);
  });
});

describe('validation', () => {
  test('bad input comes back as a readable error, not an exception', async () => {
    expect(await err('get_program', { programId: 'three' })).toMatch(/Invalid input for get_program: programId/);
    expect(await err('list_sessions', { from: 'next tuesday' })).toMatch(/use YYYY-MM-DD/);
    expect(await err('get_program', { programId: 999 })).toMatch(/No program with id 999/);
    expect(await err('delete_everything', {})).toMatch(/Unknown tool/);
  });
});
