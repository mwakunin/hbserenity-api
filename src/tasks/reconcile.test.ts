import { eq } from "drizzle-orm";
import { execFile } from "node:child_process";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import db from "@/db";
import { bookings, hosts } from "@/db/schema";
import { todayInBusinessZone } from "@/lib/dates";
import { addMembership, dayFromNow, makeHost, makeProperty, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail, testHost } from "@/test/helpers";

/** Runs the job as the schedule does: its own process, with an exit code. */
function run(): Promise<{ code: number; output: string }> {
  const root = path.resolve(import.meta.dirname, "../..");
  return new Promise((resolve) => {
    execFile(
      path.join(root, "node_modules/.bin/tsx"),
      ["src/tasks/reconcile.ts"],
      { cwd: root },
      (error, stdout, stderr) => resolve({
        code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
        output: stdout + stderr,
      }),
    );
  });
}

/** A paid stay that ended two days ago. The sweep is what completes it. */
async function finishedStay(hostId: string) {
  const property = await makeProperty({ hostId });
  const guest = await signIn(nextPhone());
  const [booking] = await db.insert(bookings).values({
    hostId,
    propertyId: property.id,
    guestId: guest.id,
    checkIn: dayFromNow(-4),
    checkOut: dayFromNow(-2),
    guestCount: 1,
    totalAmountCents: 100_000,
    status: "confirmed",
  }).returning();
  return booking.id;
}

async function statusOf(id: string) {
  const [row] = await db.select().from(bookings).where(eq(bookings.id, id));
  return row.status;
}

describe("the scheduled sweep", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("goes through every host, suspended ones included", async () => {
    const suspended = await makeHost({ status: "suspended" });
    const stays = [await finishedStay(testHost.id), await finishedStay(suspended.id)];

    const { code, output } = await run();

    expect(code, output).toBe(0);
    for (const id of stays)
      expect(await statusOf(id)).toBe("completed");
  }, 90_000);

  it("reminds a host whose paid days are ending, once", async () => {
    await db.update(hosts).set({ paidUntil: todayInBusinessZone() }).where(eq(hosts.id, testHost.id));
    const admin = await signUpWithEmail(nextEmail());
    await addMembership(admin.id, testHost.id);

    const first = await run();
    const second = await run();

    expect(first.code, first.output).toBe(0);
    expect(first.output).toContain("\"noticesSent\":1");
    expect(second.output).toContain("\"noticesSent\":0");
  }, 90_000);

  it("carries on past a host that fails, and still reports the failure", async () => {
    // Keys encrypted with a key this server no longer has. "aaa" sorts first,
    // so the others are only reached by carrying on.
    const broken = await makeHost({ subdomain: "aaa-broken" });
    await db.update(hosts).set({ mpesaCredentials: "not-something-we-encrypted" }).where(eq(hosts.id, broken.id));
    // Their own finished stay too: it has nothing to do with their keys.
    const stays = [await finishedStay(testHost.id), await finishedStay(broken.id)];

    const { code, output } = await run();

    expect(code).not.toBe(0);
    expect(output).toContain("aaa-broken");
    for (const id of stays)
      expect(await statusOf(id)).toBe("completed");
  }, 90_000);
});
