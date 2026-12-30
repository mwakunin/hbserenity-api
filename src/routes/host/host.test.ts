import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { bookings, hosts, payments } from "@/db/schema";
import { resetTokenCache } from "@/lib/mpesa";
import { loadMpesaAccount } from "@/lib/mpesa-account";
import { SETTLE_WAIT_MS } from "@/routes/host/host.handlers";
import { addMembership, app, at, dayFromNow, makeHost, makeProperty, nextPhone, resetDb, scopeOf, signIn, testHost, whileLosingAccess } from "@/test/helpers";

const KEYS = {
  shortcode: "400200",
  consumerKey: "a-consumer-key",
  consumerSecret: "a-consumer-secret",
  passkey: "a-passkey",
};

function send(method: string, path: string, headers: object, body: unknown) {
  return app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Safaricom, answering a request for a token. */
function safaricomAnswers(status: number) {
  const fn = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
    JSON.stringify(status === 200 ? { access_token: "tok", expires_in: "3599" } : { errorMessage: "Invalid" }),
    { status, headers: { "content-type": "application/json" } },
  ));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("host routes", () => {
  let admin: TestUser;

  beforeEach(async () => {
    await resetDb();
    resetTokenCache();
    admin = await signIn(nextPhone(), "admin");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("the public profile", () => {
    it("tells a visitor whose site it is, and nothing more", async () => {
      const res = await app.request("/host");

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        name: testHost.name,
        subdomain: testHost.subdomain,
        phone: null,
        email: null,
        logoUrl: null,
        brandColour: null,
        takesBookings: true,
      });
    });

    it("says when guests cannot book yet, because there is nobody to pay", async () => {
      const fresh = await makeHost({ takesMpesa: false });

      expect((await (await app.request("/host", { headers: at(fresh) })).json()).takesBookings).toBe(false);
    });
  });

  describe("changing it", () => {
    it("saves the name and contacts, for this host only", async () => {
      const other = await makeHost({ name: "Diani Villas" });

      const res = await send("PATCH", "/host", admin.headers, {
        name: "  Serenity Homes ",
        phone: "+254712345678",
        email: "stay@serenity.test",
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        name: "Serenity Homes",
        phone: "+254712345678",
        email: "stay@serenity.test",
      });
      expect((await (await app.request("/host", { headers: at(other) })).json()).name).toBe("Diani Villas");
    });

    it("clears a contact when the box is emptied", async () => {
      await send("PATCH", "/host", admin.headers, { phone: "+254712345678" });
      const res = await send("PATCH", "/host", admin.headers, { phone: "" });

      expect((await res.json()).phone).toBeNull();
    });

    it.each([
      ["nothing", {}],
      ["a blank name", { name: "  " }],
      ["a malformed email", { email: "not-an-email" }],
    ])("rejects %s", async (_case, body) => {
      expect((await send("PATCH", "/host", admin.headers, body)).status).toBe(422);
    });

    it("does not let a host change their status, their paid days or, here, their address", async () => {
      const res = await send("PATCH", "/host", admin.headers, {
        name: "Serenity",
        status: "active",
        subdomain: "somebody-else",
        paidUntil: "2099-01-01",
      });

      const [row] = await db.select().from(hosts).where(eq(hosts.id, testHost.id));
      expect(row.paidUntil).toBeNull();
      expect(res.status).toBe(200);
      expect((await res.json()).subdomain).toBe(testHost.subdomain);
    });
  });

  describe("somebody whose access is taken away while they are asking", () => {
    it("cannot change how guests reach the host", async () => {
      const res = await whileLosingAccess(admin, () => send("PATCH", "/host", admin.headers, { phone: "0712345678" }));

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: "Forbidden" });
      expect((await (await app.request("/host")).json()).phone).toBeNull();
    });

    it("cannot have guests pay another number", async () => {
      safaricomAnswers(200);

      const res = await whileLosingAccess(admin, () => send("PUT", "/host/mpesa", admin.headers, KEYS));

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: "Forbidden" });
      const [row] = await db.select().from(hosts).where(eq(hosts.id, testHost.id));
      expect(row.mpesaShortcode).toBe("174379");
    });
  });

  describe("what the signed-in person may do here", () => {
    it("says admin here, and nothing at another host", async () => {
      const other = await makeHost();

      expect(await (await app.request("/host/membership", { headers: admin.headers })).json())
        .toEqual({ roles: ["admin"] });
      expect(await (await app.request("/host/membership", { headers: { ...admin.headers, ...at(other) } })).json())
        .toEqual({ roles: [] });
    });
  });

  describe("the M-Pesa account", () => {
    it("is stored encrypted and never returned", async () => {
      safaricomAnswers(200);

      const saved = await send("PUT", "/host/mpesa", admin.headers, KEYS);
      const read = await app.request("/host/mpesa", { headers: admin.headers });

      const expected = { shortcode: "400200", till: null, isConfigured: true, environment: "sandbox" };
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual(expected);
      expect(await read.json()).toEqual(expected);

      const [row] = await db.select().from(hosts).where(eq(hosts.id, testHost.id));
      for (const secret of [KEYS.consumerKey, KEYS.consumerSecret, KEYS.passkey])
        expect(row.mpesaCredentials).not.toContain(secret);
    });

    it("is what the next payment is charged on", async () => {
      safaricomAnswers(200);
      await send("PUT", "/host/mpesa", admin.headers, KEYS);

      const account = await scopeOf().asHost(tx => loadMpesaAccount(tx, testHost.id));
      expect(account).toMatchObject(KEYS);
    });

    it("can be a till, and then a paybill again", async () => {
      const present = async () => scopeOf().asHost(tx => loadMpesaAccount(tx, testHost.id));
      safaricomAnswers(200);

      const res = await send("PUT", "/host/mpesa", admin.headers, { ...KEYS, till: "5123456" });
      expect(await res.json()).toMatchObject({ shortcode: "400200", till: "5123456" });
      expect(await present()).toMatchObject({ shortcode: "400200", till: "5123456" });

      await send("PUT", "/host/mpesa", admin.headers, KEYS);
      expect(await present()).toMatchObject({ shortcode: "400200", till: null });
    });

    it("keeps the callback address when the keys change", async () => {
      // Safaricom still holds it for prompts that were already sent.
      safaricomAnswers(200);
      await send("PUT", "/host/mpesa", admin.headers, KEYS);

      const [row] = await db.select().from(hosts).where(eq(hosts.id, testHost.id));
      expect(row.mpesaCallbackToken).toBe(testHost.mpesaCallbackToken);
    });

    it("gives a host their own callback address the first time", async () => {
      const fresh = await makeHost({ takesMpesa: false });
      await addMembership(admin.id, fresh.id);
      safaricomAnswers(200);

      expect((await send("PUT", "/host/mpesa", { ...admin.headers, ...at(fresh) }, KEYS)).status).toBe(200);

      const [row] = await db.select().from(hosts).where(eq(hosts.id, fresh.id));
      expect(row.mpesaCallbackToken?.length).toBeGreaterThan(20);
      expect(row.mpesaCallbackToken).not.toBe(testHost.mpesaCallbackToken);
    });

    it("saves nothing when Safaricom refuses the keys", async () => {
      safaricomAnswers(400);

      const res = await send("PUT", "/host/mpesa", admin.headers, KEYS);

      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].path).toEqual(["consumerKey"]);
      const [row] = await db.select().from(hosts).where(eq(hosts.id, testHost.id));
      expect(row.mpesaShortcode).toBe("174379");
    });

    it("blames Safaricom, not the keys, when Safaricom is down", async () => {
      safaricomAnswers(503);

      expect((await send("PUT", "/host/mpesa", admin.headers, KEYS)).status).toBe(502);
    });

    it.each([
      ["a paybill with letters", { shortcode: "4002AB" }],
      ["a till with letters", { till: "51234AB" }],
      ["an empty key", { consumerKey: " " }],
    ])("rejects %s without asking Safaricom", async (_case, wrong) => {
      const fetchMock = safaricomAnswers(200);

      expect((await send("PUT", "/host/mpesa", admin.headers, { ...KEYS, ...wrong })).status).toBe(422);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    /** Safaricom only answers for a payment on the paybill it was made to. */
    describe("while a guest is paying", () => {
      async function guestIsPaying(createdAt: Date, checkoutRequestId?: string) {
        const property = await makeProperty();
        const guest = await signIn(nextPhone());
        const [booking] = await db.insert(bookings).values({
          hostId: testHost.id,
          propertyId: property.id,
          guestId: guest.id,
          checkIn: dayFromNow(10),
          checkOut: dayFromNow(12),
          guestCount: 1,
          totalAmountCents: 100_000,
        }).returning();
        await db.insert(payments).values({
          hostId: testHost.id,
          bookingId: booking.id,
          amountCents: 100_000,
          phoneNumber: "+254712345678",
          pushDispatchedAt: createdAt,
          checkoutRequestId,
          createdAt,
        });
        return { booking, guest };
      }

      const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);

      /** Safaricom, taking payments. Keeps what it was asked, as `[path, shortcode]`. */
      function safaricomKnows(resultCode: number, onQuery: () => Promise<unknown> = async () => {}) {
        const asked: [string, string][] = [];
        vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path.startsWith("/oauth"))
            return Response.json({ access_token: "tok", expires_in: "3599" });

          asked.push([path.split("/")[2], JSON.parse(String(init!.body)).BusinessShortCode]);
          if (path.includes("stkpushquery")) {
            await onQuery();
            return Response.json({ ResultCode: String(resultCode), ResultDesc: "Said so" });
          }
          return Response.json({ ResponseCode: "0", CheckoutRequestID: "ws_new", MerchantRequestID: "m_new" });
        }));
        return asked;
      }

      it("first settles a payment whose result never came, on the number it was made to", async () => {
        const asked = safaricomKnows(0);
        const { booking } = await guestIsPaying(minutesAgo(6), "ws_late");

        expect((await send("PUT", "/host/mpesa", admin.headers, KEYS)).status).toBe(200);

        expect(asked).toEqual([["stkpushquery", "174379"]]);
        const [after] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
        expect(after.status).toBe("confirmed");
      });

      it("stops waiting for Safaricom, and still settles every payment on the old number", async () => {
        const answering = Promise.withResolvers<void>();
        const asked = safaricomKnows(0, () => answering.promise);
        await guestIsPaying(minutesAgo(6), "ws_slow");
        await guestIsPaying(minutesAgo(7), "ws_next");
        const statuses = async () => (await db.select().from(bookings)).map(b => b.status);

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let saved: Response;
        try {
          const saving = Promise.resolve(send("PUT", "/host/mpesa", admin.headers, KEYS));
          while (asked.length === 0)
            await new Promise(resolve => setImmediate(resolve));
          vi.advanceTimersByTime(SETTLE_WAIT_MS);
          saved = await saving;
        }
        finally {
          vi.useRealTimers();
        }

        expect(saved.status).toBe(200);
        expect(await statuses()).toEqual(["pending_payment", "pending_payment"]);

        answering.resolve();
        await vi.waitFor(async () => expect(await statuses()).toEqual(["confirmed", "confirmed"]));
        expect(asked).toEqual([["stkpushquery", "174379"], ["stkpushquery", "174379"]]);
      });

      it("lets a host replace keys that no longer work, whatever is still open", async () => {
        safaricomKnows(0);
        await guestIsPaying(minutesAgo(6), "ws_late");
        await db.update(hosts).set({ mpesaCredentials: "not-something-we-encrypted" }).where(eq(hosts.id, testHost.id));

        expect((await send("PUT", "/host/mpesa", admin.headers, KEYS)).status).toBe(200);
      });

      it("waits for a payment that is being recorded at that moment", async () => {
        safaricomKnows(0);
        const { booking } = await guestIsPaying(minutesAgo(60));

        // What `initiate` does: read the account, hold it, record the attempt.
        const saving = await scopeOf().asHost(async (tx) => {
          await loadMpesaAccount(tx, testHost.id, { hold: true });
          const answer = Promise.resolve(send("PUT", "/host/mpesa", admin.headers, KEYS));
          await new Promise(resolve => setTimeout(resolve, 500));
          await tx.update(payments).set({ createdAt: new Date() }).where(eq(payments.bookingId, booking.id));
          return { answer };
        });

        expect((await saving.answer).status).toBe(409);
      });

      it("prompts the guest on the new number if it changed as they pressed pay", async () => {
        // Their last attempt is asked about first, and the keys change just then.
        let changed: Promise<Response> | undefined;
        const asked = safaricomKnows(1032, async () => {
          changed ??= Promise.resolve(send("PUT", "/host/mpesa", admin.headers, KEYS));
          if (asked.length === 1)
            expect((await changed).status).toBe(200);
        });
        const { booking, guest } = await guestIsPaying(minutesAgo(6), "ws_old");

        const res = await send("POST", `/bookings/${booking.id}/pay`, guest.headers, {});

        expect(res.status).toBe(202);
        expect(asked.at(-1)).toEqual(["stkpush", KEYS.shortcode]);
      });

      it("waits", async () => {
        safaricomAnswers(200);
        await guestIsPaying(new Date());

        expect((await send("PUT", "/host/mpesa", admin.headers, KEYS)).status).toBe(409);
      });

      it("does not wait forever for an attempt nobody finished", async () => {
        safaricomAnswers(200);
        await guestIsPaying(new Date(Date.now() - 60 * 60 * 1000));

        expect((await send("PUT", "/host/mpesa", admin.headers, KEYS)).status).toBe(200);
      });
    });
  });
});
