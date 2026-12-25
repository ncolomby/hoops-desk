// One small database interface with two backends:
//   - Postgres through `pg` when DATABASE_URL is set (your Supabase project's connection string)
//   - PGlite (real Postgres compiled to WebAssembly) otherwise, for local development and tests
// The rest of the app only sees `Db`, so every query and business rule runs the same SQL on both.
import { SCHEMA_SQL } from './schema';
import { seedSampleData } from './seed';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a script of several SQL statements with no parameters (the schema). */
  exec(sql: string): Promise<void>;
  /** Runs `fn` in a transaction: everything commits together or nothing does. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  type Q = { query: typeof pg.query; exec: typeof pg.exec };
  const wrap = (q: Q): Db => ({
    async query<T>(sql: string, params: unknown[] = []) {
      return (await q.query<T>(sql, params)).rows;
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      return pg.transaction((tx) => fn(wrap(tx as unknown as Q)));
    },
    async close() {
      await pg.close();
    },
  });
  return wrap(pg);
}

export async function createPostgresDb(connectionString: string): Promise<Db> {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString, max: 5 });
  const make = (run: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>): Omit<Db, 'transaction' | 'close'> => ({
    async query<T>(sql: string, params: unknown[] = []) {
      return (await run(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await run(sql);  // no parameters: pg sends it as a simple query, which may hold several statements
    },
  });
  return {
    ...make((sql, params) => (params ? pool.query(sql, params) : pool.query(sql))),
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: Db = {
          ...make((sql, params) => (params ? client.query(sql, params) : client.query(sql))),
          transaction: (inner) => inner(tx),
          close: async () => {},
        };
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/** Creates the tables if they are missing, and adds the sample data to an empty database. */
export async function prepare(db: Db): Promise<void> {
  await db.exec(SCHEMA_SQL);
  const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM programs');
  if (n === 0) await seedSampleData(db);
}

// One shared connection per server process. Next.js can reload modules in development, so the
// promise is kept on globalThis to avoid opening a new database on every reload.
const globalForDb = globalThis as unknown as { hoopsDb?: Promise<Db> };

export function getDb(): Promise<Db> {
  if (!globalForDb.hoopsDb) {
    const opening = (async () => {
      const url = process.env.DATABASE_URL;
      console.log(url ? '[db] connecting to DATABASE_URL...' : '[db] opening the local database in ./.pglite...');
      const db = url ? await createPostgresDb(url) : await createPgliteDb('./.pglite');
      await prepare(db);
      console.log('[db] ready');
      return db;
    })();
    // If opening fails, forget the failed attempt so the next request tries again.
    opening.catch(() => { globalForDb.hoopsDb = undefined; });
    globalForDb.hoopsDb = opening;
  }
  return globalForDb.hoopsDb;
}
