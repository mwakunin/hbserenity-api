import { and, desc, eq, inArray } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { SettlementScope } from "@/lib/payment-settlement";
import type { AppRouteHandler, HostRouteHandler, TenantRouteHandler } from "@/lib/types";

import db from "@/db";
import { bookings, hosts, payments } from "@/db/schema";
import { asHost as runFor } from "@/db/tenant-transaction";
import { secretEquals } from "@/lib/crypto";
import { isUniqueViolation } from "@/lib/db-errors";
import {
  MPESA_ACK as ACK,
  isAllowedCallbackIp,
  MpesaError,
  parseCallback,
  queryStkStatus,
  stkPush,
  verdictFor,
} from "@/lib/mpesa";
import { loadMpesaAccount } from "@/lib/mpesa-account";
import { notifyBookingConfirmed, notifyPaymentReceipt } from "@/lib/notifications";
import {
  confirmPaidBooking,
  RESOLVABLE_STATUSES,
  settleAttemptFromProvider,
  SETTLED_STATUSES,
} from "@/lib/payment-settlement";
import { normalizeKenyanPhone } from "@/lib/phone";
import { isHostAdmin } from "@/middlewares/auth";

import type {
  CallbackRoute,
  InitiateRoute,
  ListForBookingRoute,
} from "./payments.routes";

/**
 * How long a pending push blocks another attempt outright. Safaricom's prompt
 * expires after roughly a minute; re-pushing before that would put a second
 * PIN prompt on the guest's handset for the same booking.
 *
 * Past this window we don't simply assume the prompt died — we ask. See
 * releaseStaleAttempt.
 */
const PUSH_COOLDOWN_MS = 90_000;

type StaleOutcome = "still_live" | "released" | "already_paid";

/**
 * Decides whether an existing pending attempt is finished, so a fresh push
 * can't collide with a prompt that is still open on the guest's handset.
 *
 * Simply timing out the row after a fixed window is not safe: the STK request
 * has no guaranteed lifetime, so releasing on a guess can leave two live
 * prompts and let the guest be charged twice for one booking. Safaricom is
 * asked instead, and the attempt is only released on a result code that
 * definitively means finished.
 */
async function releaseStaleAttempt(
  scope: SettlementScope,
  attempt: typeof payments.$inferSelect,
  log: {
    info: (o: object, m: string) => void;
    warn: (o: object, m: string) => void;
    error: (o: object, m: string) => void;
  },
): Promise<StaleOutcome> {
  const age = Date.now() - attempt.createdAt.getTime();

  // Inside the cooldown the prompt is almost certainly still on screen.
  if (age < PUSH_COOLDOWN_MS)
    return "still_live";

  if (!attempt.checkoutRequestId) {
    // A push went out but its id was never recorded — the process died, or the
    // write failed, after Safaricom had already accepted it. A prompt may be
    // live and there is no id to ask about, so this can never be released
    // automatically. Held pending until reconciliation or a human resolves it;
    // charging the guest twice is the worse outcome.
    if (attempt.pushDispatchedAt) {
      log.error(
        { paymentId: attempt.id },
        "Attempt has a dispatched push with no checkout id; holding it pending",
      );
      return "still_live";
    }

    // No push was ever dispatched, so no prompt exists.
    await scope.asHost(tx => tx.update(payments)
      .set({ status: "timeout", resultDesc: "Push was never dispatched" })
      .where(and(eq(payments.id, attempt.id), eq(payments.status, "pending"))));
    return "released";
  }

  // Delegated so the retry path, the callback and reconciliation all apply
  // exactly the same rules — keeping this decision in one place is what stops
  // them drifting apart.
  const outcome = await settleAttemptFromProvider(scope, attempt, log);

  if (outcome === "paid")
    return "already_paid";

  // "already_settled" means someone else finished it while we looked — the
  // attempt no longer holds, so a retry may proceed. If the winner recorded a
  // payment, the locked booking re-check before the insert catches it.
  if (outcome === "dead" || outcome === "already_settled")
    return "released";

  return "still_live";
}

export const initiate: HostRouteHandler<InitiateRoute> = async (c) => {
  const { asHost, host } = c.var;
  const { id } = c.req.valid("param");
  const { phoneNumber } = c.req.valid("json");
  const user = c.var.user!;

  const { booking, account, inFlight } = await asHost(async (tx) => {
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, id));
    const [inFlight] = await tx.select().from(payments).where(and(
      eq(payments.bookingId, id),
      eq(payments.status, "pending"),
    ));

    return { booking, inFlight, account: await loadMpesaAccount(tx, host.id) };
  });

  // 404 rather than 403 for someone else's booking — consistent with the
  // bookings routes, and it stops ids being probed.
  if (!booking || (!isHostAdmin(c) && booking.guestId !== user.id)) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (booking.status !== "pending_payment") {
    return c.json(
      { message: `A booking with status '${booking.status}' cannot be paid for` },
      HttpStatusCodes.CONFLICT,
    );
  }

  // Before anything is recorded: with no paybill there is nobody to pay, and an
  // attempt inserted here would block the booking with nothing behind it.
  const notTakingMpesa = {
    message: `${host.name} is not taking M-Pesa payments yet. Please contact them to arrange payment.`,
  };

  if (!account)
    return c.json(notTakingMpesa, HttpStatusCodes.CONFLICT);

  const payFrom = normalizeKenyanPhone(phoneNumber ?? user.phoneNumber ?? "");
  if (!payFrom) {
    return c.json(
      {
        success: false,
        error: {
          issues: [{
            code: "custom",
            path: ["phoneNumber"],
            message: "A valid Kenyan M-Pesa number is required to pay",
          }],
          name: "ZodError",
        },
      },
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  if (inFlight) {
    const outcome = await releaseStaleAttempt({ host, asHost, account }, inFlight, c.var.logger);

    if (outcome === "still_live") {
      return c.json(
        { message: "A payment prompt was already sent. Check your phone, or wait a moment before retrying." },
        HttpStatusCodes.CONFLICT,
      );
    }

    if (outcome === "already_paid") {
      return c.json(
        { message: "This booking has already been paid for." },
        HttpStatusCodes.CONFLICT,
      );
    }
  }

  // The pre-check above cannot hold on its own: two overlapping requests both
  // see "none pending" and both push, so the guest gets two PIN prompts and can
  // be charged twice. The `payments_one_pending_per_booking` partial unique
  // index is the real guard — the check just yields a clearer 409 in the
  // ordinary case.
  let attempt;
  try {
    attempt = await asHost(async (tx) => {
      // Re-read the booking under a lock. The status check near the top of
      // this handler is stale by now: releaseStaleAttempt above may have made
      // network calls to Safaricom, and a callback can confirm the booking in
      // that window. A succeeded attempt no longer holds the pending-only
      // unique index, so nothing else would stop us prompting for a booking
      // that is already paid.
      const [current] = await tx.select({ status: bookings.status })
        .from(bookings)
        .where(eq(bookings.id, booking.id))
        .for("update");

      if (!current || current.status !== "pending_payment")
        return "not_payable" as const;

      // The account too, for the same reason: the host may have saved other
      // keys since. Held until this commits, and saving keys waits for an
      // attempt that is recorded, so the prompt goes out on the account its
      // result will be checked against.
      const payee = await loadMpesaAccount(tx, host.id, { hold: true });

      if (!payee)
        return "no_account" as const;

      // A new row per attempt — payment history is append-only, so a retry
      // never overwrites the record of a previous failure.
      //
      // pushDispatchedAt is set HERE, inside the same transaction and under
      // the same lock, rather than in a follow-up write. From this commit on a
      // prompt may exist, and nothing may release the attempt without proof it
      // doesn't — doing it separately left a window where the booking could be
      // confirmed between insert and marker.
      const [payment] = await tx.insert(payments).values({
        hostId: host.id,
        bookingId: booking.id,
        phoneNumber: payFrom,
        amountCents: booking.totalAmountCents,
        pushDispatchedAt: new Date(),
      }).returning();

      return { payment, payee };
    });
  }
  catch (err) {
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "A payment prompt was already sent. Check your phone, or wait a moment before retrying." },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }

  if (attempt === "no_account")
    return c.json(notTakingMpesa, HttpStatusCodes.CONFLICT);

  if (attempt === "not_payable") {
    return c.json(
      { message: "This booking is no longer awaiting payment." },
      HttpStatusCodes.CONFLICT,
    );
  }

  const { payment, payee } = attempt;

  let push;
  try {
    push = await stkPush(payee, {
      phoneNumber: payFrom,
      amountCents: booking.totalAmountCents,
      accountReference: booking.id.slice(0, 8),
      description: "Rental booking",
    });
  }
  catch (err) {
    c.var.logger.error({ err, bookingId: booking.id }, "M-Pesa STK push failed");

    // Only settle when Safaricom definitively refused — then no prompt exists
    // and the row can stop holding the guard. A timeout, a network error or a
    // 5xx is NOT proof: the request may have landed and produced a prompt, so
    // the attempt stays pending and keeps blocking retries.
    const refusedByDaraja = err instanceof MpesaError && err.definitive;

    if (refusedByDaraja) {
      await asHost(tx => tx.update(payments)
        .set({ status: "failed", resultDesc: (err as MpesaError).message })
        .where(and(eq(payments.id, payment.id), eq(payments.status, "pending"))));
    }

    return c.json(
      { message: "Could not reach M-Pesa. Please try again shortly." },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  try {
    await asHost(tx => tx.update(payments)
      .set({
        checkoutRequestId: push.checkoutRequestId,
        merchantRequestId: push.merchantRequestId,
      })
      .where(eq(payments.id, payment.id)));
  }
  catch (err) {
    // The prompt IS live — Safaricom accepted it — but its id could not be
    // recorded. Deliberately leave the attempt pending: marking it failed here
    // would release the uniqueness guard and let a retry put a second live
    // prompt on the guest's handset.
    c.var.logger.error(
      { err, paymentId: payment.id, bookingId: booking.id },
      "STK push accepted but its checkout id could not be stored; attempt held pending",
    );

    return c.json(
      { message: "A payment request may have been sent to your phone. Please check before retrying." },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  // Sending a prompt is an external side effect, so it cannot be inside the
  // transaction that checked the booking. That leaves an irreducible window
  // between commit and the push landing, in which a late callback for an
  // earlier attempt can confirm the booking. The window cannot be closed
  // without holding a row lock across a network call, which would stall the
  // callback and risk exhausting the connection pool — so instead the outcome
  // is made visible: a prompt sent against an already-settled booking is
  // flagged for refund rather than passing silently.
  const [stillPayable] = await asHost(tx => tx.select({ status: bookings.status })
    .from(bookings)
    .where(eq(bookings.id, booking.id)));

  if (stillPayable && stillPayable.status !== "pending_payment") {
    await asHost(tx => tx.update(payments)
      .set({
        resultDesc: `Prompt sent after the booking became '${stillPayable.status}' — possible duplicate charge, needs refund review`,
      })
      // Only while still pending: a callback may already have settled this
      // attempt, and overwriting Safaricom's own description with our note
      // would destroy the provider's record of what actually happened.
      .where(and(eq(payments.id, payment.id), eq(payments.status, "pending"))));

    c.var.logger.error(
      {
        paymentId: payment.id,
        bookingId: booking.id,
        bookingStatus: stillPayable.status,
      },
      "STK prompt sent for a booking that is no longer awaiting payment",
    );
  }

  return c.json({
    paymentId: payment.id,
    status: "pending" as const,
    customerMessage: push.customerMessage
      || "A payment request has been sent to your phone.",
  }, HttpStatusCodes.ACCEPTED);
};

/**
 * The host a callback is for, from the secret in its path.
 *
 * On the OWNER connection: Safaricom sends no session and calls one address for
 * everybody, so this token is what decides the host and nothing can be scoped
 * until it is read. A suspended host is found too, because a guest who has paid
 * has paid, whatever we think of the host.
 */
async function hostForCallback(token: string) {
  const [row] = await db
    .select({
      id: hosts.id,
      name: hosts.name,
      phone: hosts.phone,
      email: hosts.email,
      token: hosts.mpesaCallbackToken,
    })
    .from(hosts)
    .where(eq(hosts.mpesaCallbackToken, token));

  return row?.token && secretEquals(row.token, token) ? row : null;
}

export const callback: AppRouteHandler<CallbackRoute> = async (c) => {
  const log = c.var.logger;

  // Safaricom does not sign callbacks, so nothing here is trusted. Every exit
  // below still returns ACK: a non-200 just makes Safaricom retry, and a
  // forged request should learn nothing from the response either way.
  const ip = c.req.header("x-forwarded-for")?.split(",")[0].trim()
    ?? c.req.header("x-real-ip");

  if (!isAllowedCallbackIp(ip)) {
    log.warn({ ip }, "M-Pesa callback from a non-allowlisted address; ignored");
    return c.json(ACK, HttpStatusCodes.OK);
  }

  const parsed = parseCallback(c.req.valid("json"));
  if (!parsed) {
    log.warn("M-Pesa callback could not be parsed; ignored");
    return c.json(ACK, HttpStatusCodes.OK);
  }

  const { token } = c.req.valid("param");
  const host = await hostForCallback(token);

  if (!host) {
    // Never the whole token: a mistyped one is most of a real one.
    log.warn({ token: token.slice(0, 6) }, "M-Pesa callback to an unknown address; ignored");
    return c.json(ACK, HttpStatusCodes.OK);
  }

  // From here on every read is this host's. Another host's checkout id finds
  // nothing, whoever sent it.
  const asHost = runFor(host.id);
  const [payment] = await asHost(tx => tx.select()
    .from(payments)
    .where(eq(payments.checkoutRequestId, parsed.checkoutRequestId)));

  if (!payment) {
    log.warn(
      { checkoutRequestId: parsed.checkoutRequestId },
      "M-Pesa callback for an unknown checkout request; ignored",
    );
    return c.json(ACK, HttpStatusCodes.OK);
  }

  // Idempotency: Safaricom re-delivers, and a settled attempt must never be
  // reopened — otherwise a replayed callback could re-confirm a cancelled
  // booking.
  //
  // `timeout` is deliberately NOT settled. It means we stopped waiting, which
  // is our guess rather than Safaricom's verdict; a late callback saying the
  // guest paid must still be honoured, or the money is taken and the booking
  // never confirms.
  if (SETTLED_STATUSES.has(payment.status)) {
    log.info(
      { paymentId: payment.id, status: payment.status },
      "M-Pesa callback for an already-settled payment; ignored",
    );
    return c.json(ACK, HttpStatusCodes.OK);
  }

  // Safaricom is the authority on whether money moved — for BOTH outcomes.
  //
  // Verifying only the success path would leave a hole: anyone able to forge a
  // *failure* could settle the attempt without proof, and the genuine success
  // callback would then be ignored as already-settled, stranding a booking the
  // guest has actually paid for.
  let verified;
  try {
    const account = await asHost(tx => loadMpesaAccount(tx, host.id));
    if (!account)
      throw new MpesaError("This host has no M-Pesa account to verify with");

    verified = await queryStkStatus(account, parsed.checkoutRequestId);
  }
  catch (err) {
    // Fail closed: leave the payment pending so reconciliation can settle it.
    // Acting on an unverifiable callback is the one outcome worth avoiding.
    log.error(
      { err, paymentId: payment.id },
      "Could not verify M-Pesa payment with Safaricom; left pending",
    );
    return c.json(ACK, HttpStatusCodes.OK);
  }

  /**
   * Settles the attempt only while it is still pending.
   *
   * The status filter makes this a compare-and-swap: two callbacks for one
   * checkout request can both read the row as pending, and without it the
   * loser would overwrite the winner — a failure clobbering a verified
   * success while its booking stayed confirmed.
   */
  const settle = (values: Partial<typeof payments.$inferInsert>) =>
    asHost(tx => tx.update(payments)
      .set(values)
      .where(and(
        eq(payments.id, payment.id),
        inArray(payments.status, RESOLVABLE_STATUSES),
      ))
      .returning({ id: payments.id }));

  const verdict = verdictFor(verified.resultCode);

  if (verdict === "indeterminate") {
    // e.g. 1001, transaction in process. Settling here would release the
    // attempt's hold while its prompt is still live, letting a retry add a
    // second one. Leave it pending for reconciliation.
    log.warn(
      { paymentId: payment.id, verified },
      "Verification is not terminal; leaving the attempt pending",
    );
    return c.json(ACK, HttpStatusCodes.OK);
  }

  if (verdict === "dead") {
    await settle({
      status: "failed",
      resultCode: verified.resultCode,
      resultDesc: verified.resultDesc,
    });

    return c.json(ACK, HttpStatusCodes.OK);
  }

  // Safaricom says the money moved. Cross-check the amount the callback
  // reported against what we asked for before confirming anything.
  if (parsed.amountCents != null && parsed.amountCents !== payment.amountCents) {
    log.error(
      {
        paymentId: payment.id,
        expected: payment.amountCents,
        received: parsed.amountCents,
      },
      "M-Pesa callback amount does not match the booking; refusing to confirm",
    );

    await settle({
      status: "failed",
      resultCode: verified.resultCode,
      resultDesc: "Amount mismatch between callback and booking",
    });

    return c.json(ACK, HttpStatusCodes.OK);
  }

  const settled = await asHost(async (tx) => {
    const won = await tx.update(payments)
      .set({
        status: "success",
        mpesaReceiptNumber: parsed.mpesaReceiptNumber,
        resultCode: verified.resultCode,
        resultDesc: verified.resultDesc,
      })
      .where(and(
        eq(payments.id, payment.id),
        inArray(payments.status, RESOLVABLE_STATUSES),
      ))
      .returning({ id: payments.id });

    // Another callback settled it first; leave its outcome alone.
    if (won.length === 0)
      return { won: false, bookingConfirmed: false };

    // Shared with the settlement path rather than repeated here: both must
    // guard on `pending_payment` identically, and both need to know whether
    // they were the call that moved the row.
    const bookingConfirmed = await confirmPaidBooking(tx, payment.bookingId);

    return { won: true, bookingConfirmed };
  });

  log.info({ paymentId: payment.id }, "M-Pesa payment confirmed");

  // After the commit, and never in a way that can change the response. A
  // callback that answers anything but 200 makes Safaricom retry indefinitely,
  // so mail must not be able to fail this request — neither call throws.
  if (settled.won) {
    await notifyPaymentReceipt({ host, asHost }, payment.id, log);

    if (settled.bookingConfirmed)
      await notifyBookingConfirmed({ host, asHost }, payment.bookingId, log);
  }

  return c.json(ACK, HttpStatusCodes.OK);
};

export const listForBooking: TenantRouteHandler<ListForBookingRoute> = async (c) => {
  const { db } = c.var;
  const { id } = c.req.valid("param");
  const user = c.var.user!;

  const [booking] = await db.select({ guestId: bookings.guestId })
    .from(bookings)
    .where(eq(bookings.id, id));

  if (!booking || (!isHostAdmin(c) && booking.guestId !== user.id)) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  // Explicit column list, not select() — checkoutRequestId and
  // merchantRequestId must never reach the client, and a bare select would
  // start leaking any correlation id added to the table later.
  const rows = await db.select({
    id: payments.id,
    bookingId: payments.bookingId,
    provider: payments.provider,
    phoneNumber: payments.phoneNumber,
    amountCents: payments.amountCents,
    status: payments.status,
    mpesaReceiptNumber: payments.mpesaReceiptNumber,
    resultDesc: payments.resultDesc,
    createdAt: payments.createdAt,
    updatedAt: payments.updatedAt,
  })
    .from(payments)
    .where(eq(payments.bookingId, id))
    .orderBy(desc(payments.createdAt));

  return c.json({ data: rows }, HttpStatusCodes.OK);
};
