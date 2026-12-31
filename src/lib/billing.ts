import type { HostStatus } from "@/db/schema";

import env from "@/env";

import type { MpesaAccount } from "./mpesa";

import { addDays, addMonths, todayInBusinessZone } from "./dates";

/**
 * What a host pays us, and what happens when they have not.
 *
 * The rules only, with no database: lib/subscriptions.ts takes the money.
 *
 * A host who has not paid stops taking **new bookings** and loses nothing else.
 * Their site stays up and guests who have booked can still pay and turn up,
 * because those guests owe us nothing and closing the site would punish them.
 */

export interface Billing {
  monthlyPriceCents: number;
  trialDays: number;
  graceDays: number;
}

/** Null when hosts are not charged, which is so until a price is set. */
export const billing: Billing | null = env.HOST_MONTHLY_PRICE_KES
  ? {
      monthlyPriceCents: env.HOST_MONTHLY_PRICE_KES * 100,
      trialDays: env.HOST_TRIAL_DAYS,
      graceDays: env.HOST_GRACE_DAYS,
    }
  : null;

/**
 *   free     not charged
 *   trial    in the days a new host has for nothing
 *   paid     paid up
 *   overdue  past the last paid day, and still taking bookings for a few more
 *   stopped  taking no new bookings until they pay
 */
export const PLAN_STATES = ["free", "trial", "paid", "overdue", "stopped"] as const;
export type PlanState = typeof PLAN_STATES[number];

export interface HostPlan {
  status: HostStatus;
  paidUntil: string | null;
}

export function planState(
  { status, paidUntil }: HostPlan,
  charged: Billing | null = billing,
  today = todayInBusinessZone(),
): PlanState {
  if (!charged || paidUntil === null)
    return "free";
  if (today <= paidUntil)
    return status === "trial" ? "trial" : "paid";
  return today <= addDays(paidUntil, charged.graceDays) ? "overdue" : "stopped";
}

/** The last day a new host has for nothing, or null if they are not charged. */
export function trialEnd(charged: Billing | null = billing): string | null {
  return charged && addDays(todayInBusinessZone(), charged.trialDays);
}

/** The last day an unpaid host takes bookings. */
export function lastBookingDay(paidUntil: string, charged: Billing | null = billing): string {
  return addDays(paidUntil, charged?.graceDays ?? 0);
}

/**
 * The last paid day after paying for `months` more.
 *
 * Paying late carries on from the day that was missed, since the bookings never
 * stopped. After they have stopped, the days without them are not charged: the
 * new month begins today, so the day before is the one it follows.
 *
 * A month is counted both from the day before it and from its own first day, and
 * the later end is given. From the day before alone, the one beginning on 1 March
 * would end on the 28th, as February does; from its first day alone, the one
 * beginning on 31 January would end on 27 February.
 */
export function renewedUntil(
  paidUntil: string,
  months: number,
  charged: Billing | null = billing,
  today = todayInBusinessZone(),
): string {
  const lastDay = today <= lastBookingDay(paidUntil, charged) ? paidUntil : addDays(today, -1);
  const fromDayBefore = addMonths(lastDay, months);
  const fromFirstDay = addDays(addMonths(addDays(lastDay, 1), months), -1);

  return fromFirstDay > fromDayBefore ? fromFirstDay : fromDayBefore;
}

/**
 * Whether a guest can book here now.
 *
 * One answer for the site and for the booking itself, so that a page never
 * offers what the next one refuses.
 */
export function takesBookings(host: HostPlan & { shortcode: string | null }): boolean {
  return host.shortcode !== null && planState(host) !== "stopped";
}

/**
 * Our own M-Pesa, which hosts pay us on. Null when they have to pay another way.
 *
 * Results come to an address of each payment's own, so the token in it says
 * which one a callback is about before anything in its body is read.
 */
export function platformAccount(callbackToken: string): MpesaAccount | null {
  const {
    PLATFORM_MPESA_SHORTCODE: shortcode,
    PLATFORM_MPESA_CONSUMER_KEY: consumerKey,
    PLATFORM_MPESA_CONSUMER_SECRET: consumerSecret,
    PLATFORM_MPESA_PASSKEY: passkey,
    PLATFORM_MPESA_TILL: till,
    MPESA_CALLBACK_BASE_URL: callbackBase,
  } = env;

  // env.ts has checked that these come together.
  if (!shortcode || !consumerKey || !consumerSecret || !passkey || !callbackBase)
    return null;

  return {
    shortcode,
    till: till ?? null,
    consumerKey,
    consumerSecret,
    passkey,
    callbackUrl: new URL(`/mpesa/callback/plan/${callbackToken}`, callbackBase).toString(),
  };
}

/** Whether a host can pay us from their Settings page. */
export const paysByMpesa = platformAccount("any") !== null;
