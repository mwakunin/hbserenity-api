import type { PgTransactionConfig } from "drizzle-orm/pg-core";

import { sql } from "drizzle-orm";

import type { AppDb } from ".";

import { appDb } from ".";

/**
 * Runs `fn` in a transaction on the runtime connection, scoped to one host.
 *
 * The only place such a transaction is opened. The transaction is the
 * mechanism, not an implementation detail: `set_config` with `is_local = true`
 * lasts until COMMIT or ROLLBACK and cannot outlive the work. A plain `SET` on
 * a pooled connection would persist and hand the next borrower the previous
 * host's identity, which is the exact leak the policies exist to prevent.
 */
export function runAsHost<T>(
  hostId: string,
  fn: (tx: AppDb) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> {
  return appDb.transaction(async (tx) => {
    // Parameterised, not interpolated: the value cannot escape into the statement.
    await tx.execute(sql`SELECT set_config('app.host_id', ${hostId}, true)`);
    return fn(tx);
  }, config);
}

/** `runAsHost` with the host already chosen. Each call is its own transaction. */
export type AsHost = <T>(
  fn: (tx: AppDb) => Promise<T>,
  config?: PgTransactionConfig,
) => Promise<T>;

/**
 * A host's work outside the one-transaction-per-request shape.
 *
 * Taking a payment is several committed steps with calls to Safaricom between
 * them, and a photo is a call to ImageKit and then a write. Holding one
 * transaction across those would keep a pooled connection, and the row locks
 * in it, for as long as somebody else's server takes to answer.
 */
export function asHost(hostId: string): AsHost {
  return (fn, config) => runAsHost(hostId, fn, config);
}
