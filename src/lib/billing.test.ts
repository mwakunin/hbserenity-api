import { describe, expect, it } from "vitest";

import { lastBookingDay, planState, renewedUntil } from "./billing";

const CHARGED = { monthlyPriceCents: 150_000, trialDays: 30, graceDays: 7 };
const TODAY = "2026-06-15";

describe("where a host stands", () => {
  it.each([
    ["on trial on its last day", "trial", "2026-06-15", "trial"],
    ["paid up on the last paid day", "active", "2026-06-15", "paid"],
    ["overdue the day after", "active", "2026-06-14", "overdue"],
    ["overdue on the last day of grace", "active", "2026-06-08", "overdue"],
    ["stopped the day after that", "active", "2026-06-07", "stopped"],
    ["stopped when a trial has long run out", "trial", "2026-01-01", "stopped"],
    ["free without a date", "active", null, "free"],
  ] as const)("is %s", (_case, status, paidUntil, expected) => {
    expect(planState({ status, paidUntil }, CHARGED, TODAY)).toBe(expected);
  });

  it("is free for everybody while no price is set, whatever date is on file", () => {
    expect(planState({ status: "active", paidUntil: "2020-01-01" }, null, TODAY)).toBe("free");
  });

  it("stops bookings on the day after the one it names", () => {
    const paidUntil = "2026-06-01";
    const last = lastBookingDay(paidUntil, CHARGED);

    expect(planState({ status: "active", paidUntil }, CHARGED, last)).toBe("overdue");
    expect(last).toBe("2026-06-08");
  });
});

describe("what paying adds", () => {
  it.each([
    ["early, onto the days already paid", "2026-06-20", 1, "2026-07-20"],
    ["late, from the day that was missed", "2026-06-10", 1, "2026-07-10"],
    ["after bookings stopped, from today", "2026-03-01", 1, "2026-07-14"],
    ["several months at once", "2026-06-20", 6, "2026-12-20"],
  ])("counts %s", (_case, paidUntil, months, expected) => {
    expect(renewedUntil(paidUntil, months, CHARGED, TODAY)).toBe(expected);
  });

  // Months are not all as long as each other, and none is cut short for it.
  it.each([
    ["the whole of March, on time", "2026-02-28", 1, "2026-02-20", "2026-03-31"],
    ["the whole of March, after bookings stopped", "2026-01-10", 1, "2026-03-01", "2026-03-31"],
    ["the whole of six months", "2026-02-28", 6, "2026-02-20", "2026-08-31"],
    ["to the end of February, on time", "2026-01-31", 1, "2026-01-20", "2026-02-28"],
    ["to the end of February, after bookings stopped", "2025-12-01", 1, "2026-01-31", "2026-02-28"],
    ["to the end of a leap February", "2028-01-31", 1, "2028-01-20", "2028-02-29"],
  ])("gives %s", (_case, paidUntil, months, today, expected) => {
    expect(renewedUntil(paidUntil, months, CHARGED, today)).toBe(expected);
  });
});
