import { and, eq, gt, inArray, isNotNull, isNull, lt, ne } from "drizzle-orm";

import db from "@/db";
import { hosts, memberships, subscriptionPayments, user } from "@/db/schema";
import env from "@/env";

import type { HostPlan } from "./billing";
import type { ParsedCallback } from "./mpesa";
import type { SettleOutcome } from "./payment-settlement";

import { billing, lastBookingDay, planState, platformAccount, renewedUntil } from "./billing";
import { generateCallbackToken } from "./crypto";
import { addDays, todayInBusinessZone } from "./dates";
import { isUniqueViolation } from "./db-errors";
import { emailDeliverable, sendEmail } from "./email";
import { MpesaError, queryStkStatus, stkPush, verdictFor } from "./mpesa";
import { RESOLVABLE_STATUSES, SETTLED_STATUSES } from "./payment-settlement";
import { isDeliverableEmail } from "./phone";
import { siteUrl } from "./subdomain";

/**
 * Hosts paying us.
 *
 * On the OWNER connection: `rentals_app`, which every host's request runs as,
 * can read these payments and cannot write one, nor move a `paid_until`. So a
 * mistake in a host's route cannot give a host a month they have not paid for.
 *
 * The same rules as a guest's payment (lib/payment-settlement.ts), with one
 * thing easier: paying twice by accident buys two months, so an attempt nobody
 * can settle may be let go after a while instead of being held for a person.
 */

interface Logger {
  info: (o: object, m: string) => void;
  warn: (o: object, m: string) => void;
  error: (o: object, m: string) => void;
}

type Attempt = typeof subscriptionPayments.$inferSelect;

/** Safaricom's prompt lasts about a minute. Until then another would be a second one. */
const PROMPT_LIVE_MS = 90_000;
/** After this no prompt is still open, whatever Safaricom can tell us. */
const PROMPT_GONE_MS = 5 * 60_000;
/** A callback has had its chance by now, so the sweep may ask instead. */
const SWEEP_AFTER_MS = 3 * 60_000;
/** Safaricom has long stopped answering about a payment this old. */
const SWEEP_FOR_MS = 3 * 24 * 60 * 60_000;

/** How many days before the last paid one a host is reminded. */
const REMIND_DAYS = 5;

const before = (ms: number) => new Date(Date.now() - ms);

/** Writes to an attempt only while its outcome is open, so the first answer stands. */
function settle(id: string, values: Partial<Attempt>, tx: Pick<typeof db, "update"> = db) {
  return tx.update(subscriptionPayments)
    .set(values)
    .where(and(
      eq(subscriptionPayments.id, id),
      inArray(subscriptionPayments.status, RESOLVABLE_STATUSES),
    ))
    .returning({ id: subscriptionPayments.id });
}

/**
 * Asks Safaricom about one attempt and applies the answer: the only way a host's
 * paid days are ever added to by a payment.
 *
 * Safe to run at the same time as itself. `reported` is what a callback claimed,
 * which is used to spot a wrong amount and to note the receipt, never as proof.
 */
async function settleAttempt(
  attempt: Attempt,
  log: Logger,
  reported?: Pick<ParsedCallback, "amountCents" | "mpesaReceiptNumber">,
): Promise<SettleOutcome> {
  const account = platformAccount(attempt.callbackToken);
  if (!account || !attempt.checkoutRequestId)
    return "unresolved";

  let status;
  try {
    status = await queryStkStatus(account, attempt.checkoutRequestId);
  }
  catch (err) {
    log.error({ err, subscriptionPaymentId: attempt.id }, "Could not ask Safaricom about a host's payment");
    return "unresolved";
  }

  const verdict = verdictFor(status.resultCode);
  if (verdict === "indeterminate")
    return "unresolved";

  const wrongAmount = reported?.amountCents !== undefined && reported.amountCents !== attempt.amountCents;

  if (verdict === "dead" || wrongAmount) {
    if (verdict !== "dead") {
      log.error(
        { subscriptionPaymentId: attempt.id, expected: attempt.amountCents, received: reported?.amountCents },
        "A host's payment does not match what was asked for; not counted",
      );
    }

    const won = await settle(attempt.id, {
      status: "failed",
      resultCode: status.resultCode,
      resultDesc: verdict === "dead" ? status.resultDesc : "The amount paid is not the amount asked for",
    });
    return won.length > 0 ? "dead" : "already_settled";
  }

  return db.transaction(async (tx) => {
    const won = await settle(attempt.id, {
      status: "success",
      mpesaReceiptNumber: reported?.mpesaReceiptNumber,
      resultCode: status.resultCode,
      resultDesc: status.resultDesc,
    }, tx);

    if (won.length === 0)
      return "already_settled";

    // Locked, so that two payments settling together both add their months.
    const [host] = await tx.select({ status: hosts.status, paidUntil: hosts.paidUntil })
      .from(hosts)
      .where(eq(hosts.id, attempt.hostId))
      .for("update");

    await tx.update(hosts)
      .set({
        // Null if the operator made them free while they were paying: stay free.
        paidUntil: host.paidUntil && renewedUntil(host.paidUntil, attempt.months),
        status: host.status === "trial" ? "active" : host.status,
      })
      .where(eq(hosts.id, attempt.hostId));

    log.info({ subscriptionPaymentId: attempt.id, hostId: attempt.hostId }, "A host paid");
    return "paid";
  });
}

export type StartRefusal
  = | "not_charged"
    | "no_account"
    | "prompt_live"
    | "already_paid"
    | "mpesa_unreachable";

/** Whether there is anything to pay: an operator can make a host free. */
async function isCharged(hostId: string): Promise<boolean> {
  const [host] = await db.select({ paidUntil: hosts.paidUntil }).from(hosts).where(eq(hosts.id, hostId));
  return Boolean(host?.paidUntil);
}

/** Sends the PIN prompt for `months` to a host's phone. */
export async function startSubscriptionPayment(
  { hostId, phoneNumber, months }: { hostId: string; phoneNumber: string; months: number },
  log: Logger,
): Promise<{ paymentId: string; customerMessage: string } | StartRefusal> {
  const callbackToken = generateCallbackToken();
  const account = platformAccount(callbackToken);

  if (!billing || !await isCharged(hostId))
    return "not_charged";
  if (!account)
    return "no_account";

  const [open] = await db.select().from(subscriptionPayments).where(and(
    eq(subscriptionPayments.hostId, hostId),
    eq(subscriptionPayments.status, "pending"),
  ));

  if (open) {
    const age = Date.now() - open.createdAt.getTime();
    if (age < PROMPT_LIVE_MS)
      return "prompt_live";

    if (await settleAttempt(open, log) === "unresolved") {
      if (age < PROMPT_GONE_MS)
        return "prompt_live";
      // Not `failed`: if it was paid after all, its result still counts.
      await settle(open.id, { status: "timeout", resultDesc: "No answer from Safaricom" });
    }

    // Read again, not taken from the answer above: its own result may have
    // arrived while we were asking, and been settled as paid by the callback.
    const [last] = await db.select({ status: subscriptionPayments.status })
      .from(subscriptionPayments)
      .where(eq(subscriptionPayments.id, open.id));
    if (last.status === "success")
      return "already_paid";

    // Nor is the host taken to be charged still: they may have been made free
    // while we were asking, and would pay for nothing.
    if (!await isCharged(hostId))
      return "not_charged";
  }

  let paymentId: string;
  try {
    const [row] = await db.insert(subscriptionPayments).values({
      hostId,
      phoneNumber,
      months,
      amountCents: billing.monthlyPriceCents * months,
      callbackToken,
    }).returning({ id: subscriptionPayments.id });
    paymentId = row.id;
  }
  catch (err) {
    // A second tap on "Pay" got here first.
    if (isUniqueViolation(err))
      return "prompt_live";
    throw err;
  }

  try {
    const push = await stkPush(account, {
      phoneNumber,
      amountCents: billing.monthlyPriceCents * months,
      accountReference: hostId.slice(0, 8),
      description: "Hosting",
    });

    // If this write is lost the callback still finds the payment, by its token.
    await db.update(subscriptionPayments)
      .set({ checkoutRequestId: push.checkoutRequestId, merchantRequestId: push.merchantRequestId })
      .where(eq(subscriptionPayments.id, paymentId));

    return {
      paymentId,
      customerMessage: push.customerMessage || "A payment request has been sent to your phone.",
    };
  }
  catch (err) {
    log.error({ err, subscriptionPaymentId: paymentId }, "Could not send a host's payment request");

    // Anything else may have reached the phone, so it stays open.
    if (err instanceof MpesaError && err.definitive)
      await settle(paymentId, { status: "failed", resultDesc: err.message });

    return "mpesa_unreachable";
  }
}

/** Safaricom's result for one payment, found by the token in its address. */
export async function settleFromCallback(token: string, parsed: ParsedCallback, log: Logger): Promise<void> {
  const [attempt] = await db.select()
    .from(subscriptionPayments)
    .where(eq(subscriptionPayments.callbackToken, token));

  if (!attempt) {
    log.warn({ token: token.slice(0, 6) }, "M-Pesa callback for no host's payment; ignored");
    return;
  }

  // Safaricom sends results again, and one that is settled stays so.
  if (SETTLED_STATUSES.has(attempt.status))
    return;

  let { checkoutRequestId } = attempt;

  if (!checkoutRequestId) {
    // It arrived before we had stored Safaricom's id, or instead of it. The
    // token is the payment's own, so the id that came with it is too.
    checkoutRequestId = parsed.checkoutRequestId;
    try {
      await settle(attempt.id, { checkoutRequestId });
    }
    catch (err) {
      if (!isUniqueViolation(err))
        throw err;
      log.warn({ subscriptionPaymentId: attempt.id }, "M-Pesa callback names another payment's request; ignored");
      return;
    }
  }

  if (checkoutRequestId !== parsed.checkoutRequestId) {
    log.warn({ subscriptionPaymentId: attempt.id }, "M-Pesa callback does not match its payment; ignored");
    return;
  }

  await settleAttempt({ ...attempt, checkoutRequestId }, log, parsed);
}

/** Asks Safaricom about payments whose result never came. Part of the sweep. */
export async function sweepSubscriptionPayments(log: Logger): Promise<{ examined: number; paid: number }> {
  const open = await db.select().from(subscriptionPayments).where(and(
    inArray(subscriptionPayments.status, RESOLVABLE_STATUSES),
    isNotNull(subscriptionPayments.checkoutRequestId),
    lt(subscriptionPayments.createdAt, before(SWEEP_AFTER_MS)),
    gt(subscriptionPayments.createdAt, before(SWEEP_FOR_MS)),
  ));

  let paid = 0;
  for (const attempt of open) {
    if (await settleAttempt(attempt, log) === "paid")
      paid += 1;
  }

  // There is no id to ask about, so only a callback can say what became of
  // these. Released meanwhile, so that the host can try again.
  await db.update(subscriptionPayments)
    .set({ status: "timeout", resultDesc: "No answer from Safaricom" })
    .where(and(
      eq(subscriptionPayments.status, "pending"),
      isNull(subscriptionPayments.checkoutRequestId),
      lt(subscriptionPayments.createdAt, before(PROMPT_GONE_MS)),
    ));

  return { examined: open.length, paid };
}

/** What a host should be written to about today, if anything. */
function noticeFor(host: HostPlan & { paidUntil: string }): "ending" | "stopped" | null {
  if (planState(host) === "stopped")
    return "stopped";

  const today = todayInBusinessZone();
  return today <= host.paidUntil && today >= addDays(host.paidUntil, -REMIND_DAYS) ? "ending" : null;
}

function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Writes to the people who run a host shortly before their paid days end, and
 * again when their bookings have stopped. Once each: `billing_notice` keeps
 * which was sent to them, and for which date, so paying starts it over.
 *
 * Returns how many hosts were written to.
 */
export async function sendBillingNotices(log: Logger): Promise<number> {
  if (!billing || !emailDeliverable)
    return 0;

  const charged = await db.select({
    id: hosts.id,
    name: hosts.name,
    subdomain: hosts.subdomain,
    status: hosts.status,
    paidUntil: hosts.paidUntil,
  }).from(hosts).where(and(isNotNull(hosts.paidUntil), ne(hosts.status, "suspended")));

  let written = 0;

  for (const host of charged) {
    const paidUntil = host.paidUntil!;
    const notice = noticeFor({ ...host, paidUntil });
    if (!notice)
      continue;

    const mark = `${paidUntil}:${notice}`;
    const admins = await db.select({
      membershipId: memberships.id,
      email: user.email,
      sent: memberships.billingNotice,
    })
      .from(memberships)
      .innerJoin(user, eq(user.id, memberships.userId))
      .where(and(eq(memberships.hostId, host.id), eq(memberships.isActive, true)));

    const recipients = admins.filter(admin => isDeliverableEmail(admin.email));

    if (recipients.length === 0) {
      // Not marked either: they are told once somebody has an address.
      log.warn({ hostId: host.id, notice }, "Nobody at this host can be written to about their plan");
      continue;
    }

    const waiting = recipients.filter(({ sent }) => sent !== mark);
    if (waiting.length === 0)
      continue;

    const settings = siteUrl(host.subdomain, "/admin/settings", env.BETTER_AUTH_URL, env.ROOT_DOMAIN);
    const last = host.status === "trial" ? "Your free trial" : "Your plan";
    const message = notice === "ending"
      ? {
          subject: `${host.name}: ${last.toLowerCase()} ends on ${formatDay(paidUntil)}`,
          body: `${last} for ${host.name} ends on ${formatDay(paidUntil)}. Your site takes new bookings until `
            + `${formatDay(lastBookingDay(paidUntil))}, and to carry on after that you can pay here:\n\n${settings}`,
        }
      : {
          subject: `${host.name} has stopped taking new bookings`,
          body: `${last} for ${host.name} ended on ${formatDay(paidUntil)}, so guests cannot make new bookings. `
            + `Your site is still up, and bookings you already have are not affected.\n\n`
            + `Bookings open again as soon as you pay:\n\n${settings}`,
        };

    let told = 0;
    for (const { membershipId, email } of waiting) {
      try {
        await sendEmail({ to: email, ...message });
      }
      catch (err) {
        // Not marked, so the next sweep tries them again.
        log.error({ err, hostId: host.id, membershipId }, "Could not write to a host about their plan");
        continue;
      }

      await db.update(memberships).set({ billingNotice: mark }).where(eq(memberships.id, membershipId));
      told += 1;
    }

    if (told > 0)
      written += 1;
  }

  return written;
}
