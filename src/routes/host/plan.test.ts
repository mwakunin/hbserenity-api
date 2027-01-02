import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { hosts, memberships, subscriptionPayments } from "@/db/schema";
import { renewedUntil } from "@/lib/billing";
import { addDays, todayInBusinessZone } from "@/lib/dates";
import { sentEmails } from "@/lib/email";
import { resetTokenCache } from "@/lib/mpesa";
import { sendBillingNotices, sweepSubscriptionPayments } from "@/lib/subscriptions";
import { addMembership, app, backendPid, dayFromNow, makeProperty, nextEmail, nextPhone, resetDb, resetRateLimits, signIn, signUpWithEmail, testHost, waitForBlockedBackend } from "@/test/helpers";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const TODAY = todayInBusinessZone();
const PRICE = 150_000;

/** What Safaricom says became of a payment: 0 paid, 1032 cancelled, 1001 not yet. */
let verdict = 0;
/** Bodies of the pushes sent, and how the next one is answered. */
let pushes: Record<string, unknown>[] = [];
let pushAnswer: () => Response;
/** Something that happens while we wait for Safaricom to say. Once. */
let whileAsking: (() => unknown) | null = null;

function safaricom() {
  verdict = 0;
  pushes = [];
  whileAsking = null;
  pushAnswer = () => Response.json({
    ResponseCode: "0",
    MerchantRequestID: `m-${pushes.length}`,
    CheckoutRequestID: `ws_CO_${pushes.length}`,
    CustomerMessage: "Success. Request accepted for processing",
  });

  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/oauth/"))
      return Response.json({ access_token: "tok", expires_in: "3599" });
    if (url.includes("/stkpushquery/")) {
      const answer = Response.json({ ResultCode: String(verdict), ResultDesc: "as asked" });
      const meanwhile = whileAsking;
      whileAsking = null;
      await meanwhile?.();
      return answer;
    }

    pushes.push(JSON.parse(String(init?.body)));
    return pushAnswer();
  }));
}

describe("what a host pays us", () => {
  let admin: TestUser;

  beforeEach(async () => {
    await resetDb();
    resetTokenCache();
    safaricom();
    admin = await signIn(nextPhone(), "admin");
  });

  afterEach(() => vi.unstubAllGlobals());

  async function given(plan: { status?: "trial" | "active"; paidUntil: string | null }) {
    await db.update(hosts).set(plan).where(eq(hosts.id, testHost.id));
  }

  async function theHost() {
    const [row] = await db.select().from(hosts).where(eq(hosts.id, testHost.id));
    return row;
  }

  async function thePayments() {
    return db.select().from(subscriptionPayments).orderBy(subscriptionPayments.createdAt);
  }

  /** Makes a payment look as old as this, for what waits before giving up. */
  async function age(minutes: number) {
    await db.update(subscriptionPayments).set({ createdAt: sql`now() - ${`${minutes} minutes`}::interval` });
  }

  const plan = async () => (await app.request("/host/plan", { headers: admin.headers })).json();

  async function pay(body: object = {}, who = admin) {
    await resetRateLimits();
    return app.request("/host/plan/payments", {
      method: "POST",
      headers: { "content-type": "application/json", ...who.headers },
      body: JSON.stringify({ phoneNumber: "0712345678", ...body }),
    });
  }

  /** Safaricom's result, posted where the push asked for it. */
  function callback(push = pushes.at(-1)!, reported: { checkoutId?: string; amount?: number } = {}) {
    return app.request(new URL(String(push.CallBackURL)).pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            CheckoutRequestID: reported.checkoutId ?? `ws_CO_${pushes.indexOf(push) + 1}`,
            ResultCode: 0,
            CallbackMetadata: {
              Item: [
                { Name: "Amount", Value: reported.amount ?? push.Amount },
                { Name: "MpesaReceiptNumber", Value: "SFK1ABCDEF" },
              ],
            },
          },
        },
      }),
    });
  }

  describe("seeing it", () => {
    it("is nothing for a host with no date", async () => {
      expect(await plan()).toEqual({
        state: "free",
        paidUntil: null,
        lastBookingDay: null,
        monthlyPriceCents: PRICE,
        paysByMpesa: true,
        payments: [],
      });
    });

    it("says until when, and when bookings would stop", async () => {
      await given({ status: "trial", paidUntil: addDays(TODAY, 3) });

      expect(await plan()).toMatchObject({
        state: "trial",
        paidUntil: addDays(TODAY, 3),
        lastBookingDay: addDays(TODAY, 10),
      });
    });

    it("is not a guest's business", async () => {
      const guest = await signIn(nextPhone());

      expect((await app.request("/host/plan", { headers: guest.headers })).status).toBe(403);
      expect((await pay({}, guest)).status).toBe(403);
    });
  });

  describe("paying it", () => {
    beforeEach(() => given({ status: "trial", paidUntil: addDays(TODAY, 3) }));

    it("goes to our number, not the host's", async () => {
      const res = await pay({ months: 2 });

      expect(res.status).toBe(202);
      expect(pushes[0]).toMatchObject({
        BusinessShortCode: "600000",
        PartyB: "600000",
        PartyA: "254712345678",
        Amount: 3000,
      });
    });

    it("adds the months once Safaricom confirms, and ends the trial", async () => {
      await pay({ months: 2 });
      expect((await plan()).payments).toMatchObject([{ months: 2, amountCents: 2 * PRICE, status: "pending" }]);
      expect((await theHost()).paidUntil).toBe(addDays(TODAY, 3));

      expect((await callback()).status).toBe(200);

      expect(await theHost()).toMatchObject({
        status: "active",
        paidUntil: renewedUntil(addDays(TODAY, 3), 2),
      });
      expect((await plan()).payments).toMatchObject([{ status: "success", mpesaReceiptNumber: "SFK1ABCDEF" }]);
    });

    it("counts a result that is sent twice once", async () => {
      await pay();
      await Promise.all([callback(), callback()]);
      await callback();

      expect((await theHost()).paidUntil).toBe(renewedUntil(addDays(TODAY, 3), 1));
    });

    it("adds nothing on a callback's word alone", async () => {
      await pay();
      verdict = 1032;
      await callback();

      expect((await theHost()).paidUntil).toBe(addDays(TODAY, 3));
      expect((await thePayments())[0].status).toBe("failed");
    });

    it("adds nothing for a different amount", async () => {
      await pay({ months: 12 });
      await callback(pushes[0], { amount: 1 });

      expect((await theHost()).paidUntil).toBe(addDays(TODAY, 3));
      expect((await thePayments())[0].status).toBe("failed");
    });

    it("ignores a result for some other request, or at an unknown address", async () => {
      await pay();

      expect((await callback(pushes[0], { checkoutId: "ws_CO_other" })).status).toBe(200);
      expect((await callback({ ...pushes[0], CallBackURL: "https://example.test/mpesa/callback/plan/guess" })).status).toBe(200);
      expect((await thePayments())[0].status).toBe("pending");
    });

    it("never answers Safaricom with an error, whatever it sends", async () => {
      const res = await app.request("/mpesa/callback/plan/anything", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[]",
      });

      expect(res.status).toBe(200);
    });

    it("does not say which address the result comes to", async () => {
      const started = JSON.stringify(await (await pay()).json());
      const seen = JSON.stringify(await plan());
      const [{ callbackToken }] = await thePayments();

      expect(started + seen).not.toContain(callbackToken);
      expect(started + seen).not.toContain("ws_CO_");
    });

    it("sends one prompt for two taps", async () => {
      const answers = await Promise.all([pay(), pay()]);

      expect(answers.map(res => res.status).sort()).toEqual([202, 409]);
      expect(pushes).toHaveLength(1);
    });

    it("lets go at once of a request Safaricom refused", async () => {
      pushAnswer = () => Response.json({ errorMessage: "Invalid PhoneNumber" }, { status: 400 });
      expect((await pay()).status).toBe(502);
      expect((await thePayments())[0].status).toBe("failed");

      safaricom();
      expect((await pay()).status).toBe(202);
    });

    it("keeps one that may have reached the phone", async () => {
      pushAnswer = () => new Response(null, { status: 503 });
      expect((await pay()).status).toBe(502);

      expect((await thePayments())[0].status).toBe("pending");
      expect((await pay()).status).toBe(409);
    });

    it("counts it when its result arrives after all, without the id we never got", async () => {
      pushAnswer = () => new Response(null, { status: 503 });
      await pay();

      await callback(pushes[0], { checkoutId: "ws_CO_first_heard_of" });

      expect((await theHost()).paidUntil).toBe(renewedUntil(addDays(TODAY, 3), 1));
    });

    it("finds out about the last one before sending another", async () => {
      await pay();
      await age(3);

      const res = await pay();

      expect(res.status).toBe(409);
      expect((await res.json()).message).toMatch(/confirmed/);
      expect((await theHost()).paidUntil).toBe(renewedUntil(addDays(TODAY, 3), 1));
    });

    it.each([
      ["and Safaricom tells us so too", 0, 3],
      ["and Safaricom has no answer for us", 1001, 6],
    ])("sends no other when the last one is paid while we ask about it, %s", async (_case, answer, minutes) => {
      await pay();
      await age(minutes);
      verdict = answer;
      whileAsking = () => {
        verdict = 0;
        return callback();
      };

      const res = await pay();

      expect(res.status).toBe(409);
      expect((await res.json()).message).toMatch(/confirmed/);
      expect(pushes).toHaveLength(1);
      expect((await theHost()).paidUntil).toBe(renewedUntil(addDays(TODAY, 3), 1));
    });

    it("sends another when the last one fails while we ask about it", async () => {
      await pay();
      await age(3);
      verdict = 1032;
      whileAsking = () => callback();

      expect((await pay()).status).toBe(202);
      expect((await thePayments()).map(p => p.status)).toEqual(["failed", "pending"]);
    });

    it("gives up waiting, and still counts a late result", async () => {
      await pay();
      verdict = 1001;
      await age(6);
      expect((await pay()).status).toBe(202);
      expect((await thePayments()).map(p => p.status)).toEqual(["timeout", "pending"]);

      verdict = 0;
      await callback(pushes[0]);
      await callback(pushes[1]);

      expect((await theHost()).paidUntil).toBe(renewedUntil(renewedUntil(addDays(TODAY, 3), 1), 1));
    });

    it("is refused when there is nothing to pay", async () => {
      await given({ paidUntil: null });

      expect((await pay()).status).toBe(409);
      expect(pushes).toEqual([]);
    });

    it.each([
      ["has failed", 1032, 3],
      ["has no answer", 1001, 6],
    ])("sends no other to a host we free while we ask about the last one, which %s", async (_case, answer, minutes) => {
      await pay();
      await age(minutes);
      verdict = answer;
      whileAsking = () => given({ paidUntil: null });

      const res = await pay();

      expect(res.status).toBe(409);
      expect((await res.json()).message).toMatch(/nothing to pay/);
      expect(pushes).toHaveLength(1);
      expect(await thePayments()).toHaveLength(1);
    });

    it("leaves a host free whom we freed while they paid", async () => {
      await pay();
      await given({ paidUntil: null });
      await callback();

      expect((await theHost()).paidUntil).toBeNull();
    });

    it.each([
      ["a number that is not Kenyan", { phoneNumber: "12345" }],
      ["no months", { months: 0 }],
      ["more than a year", { months: 13 }],
    ])("rejects %s", async (_case, wrong) => {
      expect((await pay(wrong)).status).toBe(422);
      expect(pushes).toEqual([]);
    });
  });

  describe("not paying it", () => {
    async function book() {
      const property = await makeProperty();
      const guest = await signIn(nextPhone());
      return app.request("/bookings", {
        method: "POST",
        headers: { "content-type": "application/json", ...guest.headers },
        body: JSON.stringify({
          propertyId: property.id,
          checkIn: dayFromNow(10),
          checkOut: dayFromNow(12),
          guestCount: 1,
        }),
      });
    }

    const openToBookings = async () => (await (await app.request("/host")).json()).takesBookings;

    it("changes nothing for a few days", async () => {
      await given({ paidUntil: addDays(TODAY, -7) });

      expect(await openToBookings()).toBe(true);
      expect((await book()).status).toBe(201);
    });

    it("then stops new bookings, and nothing else", async () => {
      await given({ paidUntil: addDays(TODAY, -7) });
      const { id } = await (await book()).json();
      await given({ paidUntil: addDays(TODAY, -8) });

      expect(await openToBookings()).toBe(false);
      expect((await book()).status).toBe(409);

      expect((await app.request("/properties")).status).toBe(200);
      expect((await app.request(`/bookings/${id}`, { headers: admin.headers })).status).toBe(200);
      expect((await app.request("/staff", { headers: admin.headers })).status).toBe(200);
    });

    it("opens again as soon as it is paid", async () => {
      await given({ paidUntil: addDays(TODAY, -60) });
      await pay();
      await callback();

      expect(await openToBookings()).toBe(true);
      expect((await theHost()).paidUntil).toBe(renewedUntil(addDays(TODAY, -60), 1));
    });
  });

  describe("the sweep", () => {
    it("settles a payment whose result never came", async () => {
      await given({ paidUntil: TODAY });
      await pay();
      expect(await sweepSubscriptionPayments(log)).toEqual({ examined: 0, paid: 0 });

      await age(4);
      expect(await sweepSubscriptionPayments(log)).toEqual({ examined: 1, paid: 1 });
      expect((await theHost()).paidUntil).toBe(renewedUntil(TODAY, 1));

      expect(await sweepSubscriptionPayments(log)).toEqual({ examined: 0, paid: 0 });
    });

    it("counts a payment once when its result arrives while the sweep asks about it", async () => {
      await given({ paidUntil: TODAY });
      await pay();
      await age(4);
      whileAsking = () => callback();

      expect(await sweepSubscriptionPayments(log)).toEqual({ examined: 1, paid: 0 });
      expect((await theHost()).paidUntil).toBe(renewedUntil(TODAY, 1));
    });

    it("adds the months of two payments when it settles one as the other's result arrives", async () => {
      await given({ paidUntil: TODAY });
      await pay();
      await age(6);
      verdict = 1001;
      await pay();
      expect((await thePayments()).map(p => p.status)).toEqual(["timeout", "pending"]);
      verdict = 0;

      // Both reach the host's row before either has it, so each would read the
      // same last paid day if nothing made one wait for the other.
      let settling: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, testHost.id)).for("update");
        const holder = await backendPid(tx);
        settling = Promise.all([sweepSubscriptionPayments(log), callback(pushes[1])]);

        expect(await waitForBlockedBackend(holder, 2)).toBe(true);
      });
      await settling;

      expect((await thePayments()).map(p => p.status)).toEqual(["success", "success"]);
      expect((await theHost()).paidUntil).toBe(renewedUntil(renewedUntil(TODAY, 1), 1));
    });

    it("frees one that never got an id, so that the host can try again", async () => {
      await given({ paidUntil: TODAY });
      pushAnswer = () => new Response(null, { status: 503 });
      await pay();
      await age(6);

      await sweepSubscriptionPayments(log);

      expect((await thePayments())[0].status).toBe("timeout");
    });
  });

  describe("reminders", () => {
    const sentTo = () => sentEmails.map(mail => mail.to);
    let email: string;

    beforeEach(async () => {
      email = nextEmail();
      const person = await signUpWithEmail(email);
      await addMembership(person.id, testHost.id);
      const former = await signUpWithEmail(nextEmail());
      await addMembership(former.id, testHost.id, "admin", false);
      sentEmails.length = 0;
    });

    it("go out once before the end, to those who run the site and can be written to", async () => {
      await given({ status: "trial", paidUntil: addDays(TODAY, 5) });

      expect(await sendBillingNotices(log)).toBe(1);
      expect(await sendBillingNotices(log)).toBe(0);

      expect(sentTo()).toEqual([email]);
      expect(sentEmails[0].body).toContain(`http://${testHost.subdomain}.localhost:9999/admin/settings`);
      expect(sentEmails[0].subject).toContain("your free trial ends");
    });

    it("go out again when bookings stop", async () => {
      await given({ paidUntil: addDays(TODAY, 2) });
      await sendBillingNotices(log);
      await given({ paidUntil: addDays(TODAY, -8) });
      await sendBillingNotices(log);
      await sendBillingNotices(log);

      expect(sentEmails.map(mail => /stopped/.test(mail.subject))).toEqual([false, true]);
    });

    it.each([
      ["is free", { paidUntil: null }],
      ["has paid well ahead", { paidUntil: addDays(TODAY, 6) }],
      ["is overdue and has been told", { paidUntil: addDays(TODAY, -1) }],
    ])("do not go to a host who %s", async (_case, state) => {
      await given(state);

      expect(await sendBillingNotices(log)).toBe(0);
      expect(sentEmails).toEqual([]);
    });

    it("wait until somebody at the host has an address", async () => {
      await given({ paidUntil: addDays(TODAY, 1) });
      const staff = eq(memberships.hostId, testHost.id);
      await db.update(memberships).set({ isActive: false }).where(staff);
      // Signed up by phone, so the address on the account is a made-up one.
      await addMembership((await signIn(nextPhone())).id, testHost.id);

      expect(await sendBillingNotices(log)).toBe(0);

      await db.update(memberships).set({ isActive: true }).where(staff);
      expect(await sendBillingNotices(log)).toBe(1);
      expect(sentTo()).toContain(email);
    });

    it("are tried again if the mail could not be sent", async () => {
      await given({ paidUntil: addDays(TODAY, 1) });
      const push = vi.spyOn(sentEmails, "push").mockImplementationOnce(() => {
        throw new Error("mail is down");
      });

      expect(await sendBillingNotices(log)).toBe(0);
      expect(await sendBillingNotices(log)).toBe(1);
      push.mockRestore();
    });

    it("reach everybody else, once, when one address fails every time", async () => {
      const others = [nextEmail(), nextEmail()];
      for (const other of others)
        await addMembership((await signUpWithEmail(other)).id, testHost.id);
      sentEmails.length = 0;
      await given({ paidUntil: addDays(TODAY, 1) });

      // The one in the middle, so there is somebody on either side of it.
      const deliver = sentEmails.push.bind(sentEmails);
      const push = vi.spyOn(sentEmails, "push").mockImplementation((...mail) => {
        if (mail[0].to === others[0])
          throw new Error("no such mailbox");
        return deliver(...mail);
      });

      for (let run = 0; run < 3; run++)
        await sendBillingNotices(log);
      expect(sentTo().sort()).toEqual([email, others[1]].sort());

      // And that one as soon as it works.
      push.mockRestore();
      await sendBillingNotices(log);
      await sendBillingNotices(log);
      expect(sentTo().sort()).toEqual([email, ...others].sort());
    });
  });
});
