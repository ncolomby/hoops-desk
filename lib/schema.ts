// Tables for a youth basketball program. Works on Supabase (Postgres) and PGlite unchanged.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS programs (
  id           serial PRIMARY KEY,
  name         text NOT NULL,
  age_group    text NOT NULL CHECK (age_group IN ('U10', 'U12', 'U14')),
  season       text NOT NULL,          -- e.g. 'Winter 2027'
  season_year  int  NOT NULL,          -- age groups are based on age at Dec 31 of this year
  day_of_week  text NOT NULL,          -- 'Saturday'
  start_time   text NOT NULL,          -- '09:00', local time
  location     text NOT NULL,
  capacity     int  NOT NULL CHECK (capacity > 0),
  price_cents  int  NOT NULL CHECK (price_cents >= 0)
);

CREATE TABLE IF NOT EXISTS sessions (
  id             serial PRIMARY KEY,
  program_id     int NOT NULL REFERENCES programs(id),
  starts_at      timestamptz NOT NULL,
  cancelled      boolean NOT NULL DEFAULT false,
  cancel_reason  text
);

CREATE TABLE IF NOT EXISTS participants (
  id            serial PRIMARY KEY,
  first_name    text NOT NULL,
  last_name     text NOT NULL,
  birth_year    int  NOT NULL,
  parent_name   text NOT NULL,
  parent_email  text NOT NULL,
  parent_phone  text NOT NULL
);

CREATE TABLE IF NOT EXISTS registrations (
  id              serial PRIMARY KEY,
  participant_id  int NOT NULL REFERENCES participants(id),
  program_id      int NOT NULL REFERENCES programs(id),
  paid_cents      int NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  registered_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (participant_id, program_id)
);

CREATE INDEX IF NOT EXISTS sessions_program_idx ON sessions(program_id, starts_at);
CREATE INDEX IF NOT EXISTS registrations_program_idx ON registrations(program_id);
`;
