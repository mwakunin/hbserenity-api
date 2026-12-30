/* eslint-disable no-console */
import { asc } from "drizzle-orm";

import type { CurrentHost } from "@/lib/types";

import db, { closeConnections } from "@/db";
import { hosts } from "@/db/schema";
import { asHost as runFor } from "@/db/tenant-transaction";
import env from "@/env";
import {
  completePastStays,
  paymentsNeedingAttention,
  reconcilePayments,
  releaseUndispatched,
} from "@/lib/reconciliation";
import { closeRedis } from "@/lib/redis";
import { sendBillingNotices, sweepSubscriptionPayments } from "@/lib/subscriptions";

/**
 * The scheduled reconciliation run, for every host in turn.
 *
 * A CLI entry point rather than a call to `POST /admin/payments/reconcile`,
 * because that endpoint needs an admin session and a cron job cannot complete
 * a phone-OTP or email sign-in. The alternative — a shared secret header —
 * would add an authentication path and a credential to rotate for something
 * that never needs to cross the network at all.
 *
 * Runs from the same image as the API, with a different command:
 *
 *   docker run --rm --env-file .env.production <image> \
 *     node ./dist/src/tasks/reconcile.js
 *
 * Safe to run concurrently with itself and with live traffic — every write in
 * the sweep is a compare-and-swap.
 */

function log(fields: object, message: string) {
  // One JSON line per event, so a log collector can read it and cron mail
  // stays legible.
  console.log(JSON.stringify({ level: "info", task: "reconcile", message, ...fields }));
}

function logError(fields: object, message: string) {
  console.error(JSON.stringify({ level: "error", task: "reconcile", message, ...fields }));
}

const logger = {
  info: log,
  warn: log,
  error: logError,
};

/**
 * One host's sweep. Every read and write in it is theirs alone. Returns how many
 * of their payments need a person to look at them, and whether asking Safaricom
 * about the open ones failed.
 */
async function sweep(host: CurrentHost): Promise<{ needingAttention: number; paymentsFailed: boolean }> {
  const asHost = runFor(host.id);

  // Settle attempts whose outcome was never confirmed. The rest does not depend
  // on it: with keys that no longer decrypt, stays still end, and the payments
  // nobody could settle are the very ones to point out.
  const payments = await reconcilePayments({ host, asHost }, logger).catch((err) => {
    logError({ host: host.subdomain, err: String(err) }, "This host's payments could not be reconciled");
    return null;
  });

  // Free attempts that never reached a push, so retries are not blocked.
  const releasedUndispatched = await asHost(releaseUndispatched);

  // Move finished stays to `completed`. Nothing else advances a booking, so
  // without this no stay ever becomes reviewable.
  const staysCompleted = await asHost(completePastStays);

  // Surfaced, not resolved: these need a human. Counted here so a scheduled
  // run is where you notice them growing.
  const attention = await asHost(paymentsNeedingAttention);

  log({
    host: host.subdomain,
    ...payments,
    releasedUndispatched,
    staysCompleted,
    needingAttention: attention.length,
  }, "Host reconciled");

  if (attention.length > 0) {
    logError(
      { host: host.subdomain, count: attention.length, reasons: attention.map(a => a.reason) },
      "Payments need manual attention",
    );
  }

  return { needingAttention: attention.length, paymentsFailed: payments === null };
}

async function main() {
  const startedAt = Date.now();
  log({ env: env.NODE_ENV }, "Reconciliation started");

  // Suspended hosts too: a guest who paid before the suspension has still paid.
  const everyHost = await db.select({
    id: hosts.id,
    name: hosts.name,
    subdomain: hosts.subdomain,
    status: hosts.status,
    phone: hosts.phone,
    email: hosts.email,
  }).from(hosts).orderBy(asc(hosts.subdomain));

  const failed: string[] = [];
  let needingAttention = 0;

  // One at a time, and one host's trouble is not another's: keys that no longer
  // decrypt must not stop everybody else's payments from settling.
  for (const host of everyHost) {
    try {
      const swept = await sweep(host);
      needingAttention += swept.needingAttention;
      if (swept.paymentsFailed)
        failed.push(host.subdomain);
    }
    catch (err) {
      failed.push(host.subdomain);
      logError({ host: host.subdomain, err: String(err) }, "This host could not be reconciled");
    }
  }

  // What hosts pay us. Theirs together, since it is one account: ours.
  try {
    const plans = await sweepSubscriptionPayments(logger);
    log({ ...plans, noticesSent: await sendBillingNotices(logger) }, "Hosts' plans reconciled");
  }
  catch (err) {
    failed.push("hosts' plans");
    logError({ err: String(err) }, "Hosts' plans could not be reconciled");
  }

  log({
    hosts: everyHost.length,
    failed,
    // The scheduled workflow reads this one, from the last line.
    needingAttention,
    durationMs: Date.now() - startedAt,
  }, "Reconciliation finished");

  if (failed.length > 0)
    throw new Error(`Could not reconcile: ${failed.join(", ")}`);
}

main()
  .then(async () => {
    await closeConnections();
    await closeRedis();
    process.exit(0);
  })
  .catch(async (err) => {
    logError({ err: String(err) }, "Reconciliation failed");
    await closeConnections();
    await closeRedis().catch(() => {});
    // Non-zero so cron, or whatever scheduler runs this, reports a failure
    // rather than silently succeeding forever.
    process.exit(1);
  });
