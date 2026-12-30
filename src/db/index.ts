import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import env from "@/env";

import * as authSchema from "./auth-schema";
import { sslConfigFor } from "./connection";
// schema.ts re-exports the Better-Auth-owned tables, so this is the whole model.
import * as schema from "./schema";

/**
 * Three connections, deliberately.
 *
 * `db` connects as the OWNER and sees every host's rows. That is right for
 * migrations, the test harness, finding which host an address belongs to, the
 * operator's own pages and the nightly sweep's list of hosts, and catastrophic
 * for anything else. `db-access.test.ts` holds the list of files allowed it.
 *
 * `appDb` connects as `rentals_app` (db/roles.sql): not the owner, not a
 * superuser, and therefore subject to the row-level security policies. Every
 * request that acts for a host goes through it, inside a transaction that has
 * set `app.host_id`. See db/tenant-transaction.ts and middlewares/tenant.ts.
 *
 * `authDb` connects as `rentals_auth`, for Better Auth alone: the only role
 * that can read sessions, password hashes and verification tokens.
 *
 * With one connection as the owner the policies would still exist, still be
 * listed by `pg_policies`, and still do nothing at all.
 */

/**
 * How long to wait for a free connection before giving up.
 *
 * `pg` waits forever by default, so a database that has gone away turns every
 * request into one that hangs rather than one that fails, `/health` included.
 */
const CONNECTION_TIMEOUT_MS = 5_000;

function connect(name: string, connectionString: string) {
  const pool = new Pool({
    connectionString,
    // Neon (and most managed Postgres) require TLS; local Docker doesn't offer it.
    ssl: sslConfigFor(connectionString),
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  });

  // An `error` event with no listener ends the process, so without this a
  // routine Postgres restart takes the API down instead of costing one idle
  // connection.
  pool.on("error", err => console.error(`[db:${name}] idle client error:`, err));

  return pool;
}

export const pool = connect("owner", env.DATABASE_URL);

const db = drizzle({ client: pool, casing: "snake_case", schema });

export const appPool = connect("app", env.APP_DATABASE_URL);

export const appDb = drizzle({ client: appPool, casing: "snake_case", schema });

export const authPool = connect("auth", env.AUTH_DATABASE_URL);

/** Better Auth's adapter, and only it (lib/auth.ts). */
export const authDb = drizzle({ client: authPool, casing: "snake_case", schema: authSchema });

/** One host's transaction, never the pool. */
export type AppDb = Parameters<Parameters<typeof appDb.transaction>[0]>[0];

/**
 * Whether every connection can run a query.
 *
 * All three, because each signs in as its own role: the owner can be up while
 * `rentals_app` cannot connect, and then no host's site works.
 */
export async function checkConnections(): Promise<{ up: boolean; errors: Record<string, string> }> {
  const errors: Record<string, string> = {};

  await Promise.all(Object.entries({ owner: pool, app: appPool, auth: authPool }).map(
    async ([name, target]) => {
      try {
        await target.query("SELECT 1");
      }
      catch (err) {
        errors[name] = err instanceof Error ? err.message : String(err);
      }
    },
  ));

  return { up: Object.keys(errors).length === 0, errors };
}

export async function closeConnections() {
  await Promise.allSettled([pool.end(), appPool.end(), authPool.end()]);
}

export default db;
