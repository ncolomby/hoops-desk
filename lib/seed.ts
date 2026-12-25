// Sample data for local development and tests. Every name, email and phone number is invented
// (emails use example.com, phones use the reserved 555-01xx range).
import type { Db } from './db';

type Kid = [first: string, last: string, birthYear: number, parentFirst: string];

// Age groups for the 2027 season: U10 = born 2018-2019, U12 = 2016-2017, U14 = 2014-2015.
const KIDS: Kid[] = [
  // U10
  ['Ethan', 'Chen', 2018, 'Grace'], ['Ava', 'Singh', 2018, 'Raj'], ['Noah', 'Okafor', 2019, 'Chidi'],
  ['Mia', 'Rossi', 2018, 'Elena'], ['Lucas', 'Martin', 2019, 'Claire'], ['Zara', 'Ahmed', 2018, 'Omar'],
  ['Leo', 'Kowalski', 2019, 'Anna'], ['Isla', 'Brown', 2018, 'Mark'], ['Mateo', 'Silva', 2019, 'Paula'],
  ['Chloe', 'Wright', 2018, 'Ben'], ['Arjun', 'Mehta', 2019, 'Priya'], ['Sofia', 'Garcia', 2018, 'Luis'],
  ['Owen', 'Campbell', 2019, 'Heather'], ['Nora', 'Haddad', 2018, 'Sami'],
  // U12
  ['Maya', 'Chen', 2016, 'Grace'], ['Liam', 'Patel', 2016, 'Nisha'], ['Jayden', 'Williams', 2017, 'Tasha'],
  ['Emma', 'Tremblay', 2016, 'Julie'], ['Aiden', 'Nguyen', 2017, 'Thanh'], ['Olivia', 'Clarke', 2016, 'Simon'],
  ['Ryan', 'Murphy', 2017, 'Kevin'], ['Hannah', 'Lee', 2016, 'Jin'], ['Daniel', 'Osei', 2017, 'Kwame'],
  ['Amira', 'Hassan', 2016, 'Yusuf'], ['Caleb', 'Thompson', 2017, 'Rachel'], ['Ella', 'Fraser', 2016, 'Ian'],
  ['Marcus', 'Johnson', 2017, 'Denise'], ['Leah', 'Kaur', 2016, 'Harpreet'], ['Gabriel', 'Santos', 2017, 'Maria'],
  ['Ruby', 'Walsh', 2016, 'Sean'], ['Ishaan', 'Reddy', 2017, 'Kiran'], ['Lily', 'Novak', 2016, 'Petra'],
  // U14
  ['Liam', 'Nguyen', 2014, 'Minh'], ['Jordan', 'Baptiste', 2014, 'Andre'], ['Sarah', 'Kim', 2015, 'Daniel'],
  ['Tyler', 'MacDonald', 2015, 'Fiona'], ['Aaliyah', 'Grant', 2014, 'Monique'], ['Nathaniel', 'Adeyemi', 2015, 'Tunde'],
  ['Grace', 'Wong', 2014, 'Henry'], ['Evan', 'Petrov', 2015, 'Ivan'], ['Kiara', 'Douglas', 2014, 'Lisa'],
  ['Samuel', 'Ali', 2015, 'Farah'], ['Brooke', 'Taylor', 2014, 'Jason'], ['Dev', 'Sharma', 2015, 'Anil'],
  ['Naomi', 'Bergeron', 2014, 'Sylvie'], ['Isaac', 'Cohen', 2015, 'David'],
];

type Program = [name: string, ageGroup: 'U10' | 'U12' | 'U14', day: string, firstDate: string, time: string, location: string, capacity: number, priceCents: number];

const PROGRAMS: Program[] = [
  ['U10 Fundamentals (Saturday)', 'U10', 'Saturday', '2027-01-09', '09:00', 'Westside Community Centre, Gym A', 16, 18000],
  ['U10 Fundamentals (Sunday)', 'U10', 'Sunday', '2027-01-10', '10:00', 'Northfield Secondary School Gym', 16, 18000],
  ['U12 Skills & Drills', 'U12', 'Tuesday', '2027-01-12', '18:00', 'Westside Community Centre, Gym A', 18, 20000],
  ['U12 Game Play', 'U12', 'Saturday', '2027-01-09', '11:00', 'Westside Community Centre, Gym B', 20, 20000],
  ['U14 Competitive Prep', 'U14', 'Thursday', '2027-01-14', '19:00', 'Northfield Secondary School Gym', 14, 24000],
  ['U14 Shooting Clinic', 'U14', 'Sunday', '2027-01-10', '13:00', 'Lakeview Recreation Centre', 12, 15000],
];

const WEEKS = 10;

// Which kids (by index in KIDS) are registered in each program. U12 Skills is one spot from full
// (Maya Chen is not in it); the U14 Shooting Clinic is full.
const REGISTERED: number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [10, 11, 12, 13, 2, 7],
  [15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31],
  [15, 17, 19, 21, 23, 25, 27, 29, 31],
  [32, 33, 34, 35, 36, 37, 38, 39, 40, 41],
  [32, 34, 36, 38, 40, 42, 43, 44, 45, 33, 35, 37],
];

/** Toronto is UTC-5 until DST starts on Sunday March 14, 2027, then UTC-4. */
function torontoOffset(date: string): string {
  return date >= '2027-03-14' ? '-04' : '-05';
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function seedSampleData(db: Db): Promise<void> {
  // A fixed pseudo-random sequence, so the sample data is the same on every machine.
  let state = 20270109;
  const rand = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);

  await db.transaction(async (tx) => {
    for (const [first, last, birthYear, parentFirst] of KIDS) {
      const phone = `905-555-01${String(Math.floor(rand() * 100)).padStart(2, '0')}`;
      await tx.query(
        `INSERT INTO participants (first_name, last_name, birth_year, parent_name, parent_email, parent_phone)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [first, last, birthYear, `${parentFirst} ${last}`, `${parentFirst}.${last}@example.com`.toLowerCase(), phone],
      );
    }
    for (const [i, [name, ageGroup, day, firstDate, time, location, capacity, price]] of PROGRAMS.entries()) {
      const [{ id }] = await tx.query<{ id: number }>(
        `INSERT INTO programs (name, age_group, season, season_year, day_of_week, start_time, location, capacity, price_cents)
         VALUES ($1, $2, 'Winter 2027', 2027, $3, $4, $5, $6, $7) RETURNING id`,
        [name, ageGroup, day, time, location, capacity, price],
      );
      for (let w = 0; w < WEEKS; w++) {
        const date = addDays(firstDate, 7 * w);
        await tx.query('INSERT INTO sessions (program_id, starts_at) VALUES ($1, $2)', [id, `${date} ${time}:00${torontoOffset(date)}`]);
      }
      for (const k of REGISTERED[i]) {
        const r = rand();
        const paid = r < 0.75 ? price : r < 0.9 ? price / 2 : 0;
        await tx.query('INSERT INTO registrations (participant_id, program_id, paid_cents) VALUES ($1, $2, $3)', [k + 1, id, paid]);
      }
    }
  });
}
