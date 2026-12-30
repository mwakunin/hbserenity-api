import { eq } from "drizzle-orm";
import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestHost, TestUser } from "@/test/helpers";

import db from "@/db";
import { amenities, bookings, hosts, payments, properties, propertyBlackouts, propertyImages, propertyRateOverrides, refunds } from "@/db/schema";
import { sentEmails } from "@/lib/email";
import { resetTokenCache } from "@/lib/mpesa";
import { sealCredentials } from "@/lib/mpesa-account";
import { addMembership, app, at, dayFromNow, makeHost, makeProperty, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail, testHost } from "@/test/helpers";

/**
 * Two hosts on one server, over HTTP.
 *
 * `rls.test.ts` shows the database refusing. This shows what the people see:
 * an admin of one host, holding the real ids of another's records, gets the
 * same answer as for ids that do not exist.
 */
describe("one host and another", () => {
  let other: TestHost;
  let admin: TestUser;
  let guest: TestUser;
  let theirs: {
    property: typeof properties.$inferSelect;
    booking: typeof bookings.$inferSelect;
    payment: typeof payments.$inferSelect;
    image: typeof propertyImages.$inferSelect;
    blackout: typeof propertyBlackouts.$inferSelect;
    rate: typeof propertyRateOverrides.$inferSelect;
    amenity: typeof amenities.$inferSelect;
  };

  beforeEach(async () => {
    await resetDb();
    resetTokenCache();

    other = await makeHost({ name: "Diani Villas", email: "hello@diani.test" });
    admin = await signIn(nextPhone(), "admin");
    guest = await signUpWithEmail(nextEmail());

    const hostId = other.id;
    const property = await makeProperty({ hostId, title: "Their villa" });
    const [booking] = await db.insert(bookings).values({
      hostId,
      propertyId: property.id,
      guestId: guest.id,
      checkIn: dayFromNow(10),
      checkOut: dayFromNow(12),
      guestCount: 2,
      totalAmountCents: 100_000,
      status: "pending_payment",
    }).returning();
    const [payment] = await db.insert(payments).values({
      hostId,
      bookingId: booking.id,
      amountCents: 100_000,
      phoneNumber: "+254712345678",
      status: "success",
      mpesaReceiptNumber: "SDJ4H2K1LM",
    }).returning();
    const [image] = await db.insert(propertyImages)
      .values({ hostId, propertyId: property.id, url: "https://cdn.test/a.jpg", fileId: "a" })
      .returning();
    const [blackout] = await db.insert(propertyBlackouts)
      .values({ hostId, propertyId: property.id, startDate: dayFromNow(30), endDate: dayFromNow(32) })
      .returning();
    const [rate] = await db.insert(propertyRateOverrides)
      .values({ hostId, propertyId: property.id, startDate: dayFromNow(40), endDate: dayFromNow(42), pricePerNightCents: 900_000 })
      .returning();
    const [amenity] = await db.insert(amenities).values({ hostId, name: "Private jetty" }).returning();

    theirs = { property, booking, payment, image, blackout, rate, amenity };
  });

  afterEach(() => vi.unstubAllGlobals());

  function send(method: string, path: string, person: TestUser | null, body?: unknown, host: TestHost = testHost) {
    return app.request(path, {
      method,
      headers: { "content-type": "application/json", ...person?.headers, ...at(host) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  it("lists nothing of the other host's", async () => {
    await makeProperty({ title: "My flat" });

    const titles = (await (await send("GET", "/properties", null)).json()).data.map((p: { title: string }) => p.title);
    expect(titles).toEqual(["My flat"]);

    for (const path of ["/bookings", "/blackouts", "/admin/payments", "/amenities"]) {
      const { data } = await (await send("GET", path, admin)).json();
      expect(data, path).toEqual([]);
    }
  });

  it("counts none of the other host's money", async () => {
    const { totals, meta } = await (await send("GET", "/admin/payments", admin)).json();

    expect(meta.total).toBe(0);
    expect(Object.values(totals).every(v => v === 0)).toBe(true);
  });

  // The number is what the people it belongs to are answered. Their home has a
  // booking, so it cannot be deleted even by them.
  it.each<[string, string, number, () => string, unknown?]>([
    ["open the home", "GET", 200, () => `/properties/${theirs.property.id}`],
    ["edit the home", "PATCH", 200, () => `/properties/${theirs.property.id}`, { title: "Mine now" }],
    ["delete the home", "DELETE", 409, () => `/properties/${theirs.property.id}`],
    ["see its free dates", "GET", 200, () => `/properties/${theirs.property.id}/availability?from=${dayFromNow(1)}&to=${dayFromNow(9)}`],
    ["price a stay in it", "GET", 200, () => `/properties/${theirs.property.id}/quote?checkIn=${dayFromNow(1)}&checkOut=${dayFromNow(3)}`],
    ["read its reviews", "GET", 200, () => `/properties/${theirs.property.id}/reviews`],
    ["see its rates", "GET", 200, () => `/properties/${theirs.property.id}/rate-overrides`],
    ["see its photos", "GET", 200, () => `/properties/${theirs.property.id}/images`],
    ["upload a photo to it", "POST", 200, () => `/properties/${theirs.property.id}/images/upload-auth`, { fileName: "a.jpg" }],
    ["change its photo", "PATCH", 200, () => `/property-images/${theirs.image.id}`, { isCover: true }],
    ["delete its photo", "DELETE", 204, () => `/property-images/${theirs.image.id}`],
    ["unblock its dates", "DELETE", 204, () => `/blackouts/${theirs.blackout.id}`],
    ["drop its rate", "DELETE", 204, () => `/rate-overrides/${theirs.rate.id}`],
    ["read the booking", "GET", 200, () => `/bookings/${theirs.booking.id}`],
    ["cancel the booking", "POST", 200, () => `/bookings/${theirs.booking.id}/cancel`, {}],
    ["read the booking's payments", "GET", 200, () => `/bookings/${theirs.booking.id}/payments`],
    ["refund the payment", "POST", 201, () => `/admin/payments/${theirs.payment.id}/refunds`, { amountCents: 100_000, mpesaReference: "SDJ4H2K1LN", reason: "Not mine" }],
    ["read the refunds", "GET", 200, () => `/admin/payments/${theirs.payment.id}/refunds`],
  ])("does not let an admin %s", async (_case, method, theirAnswer, path, body) => {
    const res = await send(method, path(), admin, body);
    expect(res.status).toBe(404);

    // The same request from the people it belongs to works. Otherwise a wrong
    // path in this table would pass as a refusal.
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 })));
    const keeper = await signIn(nextPhone());
    await addMembership(keeper.id, other.id);
    expect((await send(method, path(), keeper, body, other)).status).toBe(theirAnswer);
  });

  it.each([
    ["book a stay in the home", "/bookings", () => ({ propertyId: theirs.property.id, checkIn: dayFromNow(1), checkOut: dayFromNow(3), guestCount: 1 })],
    ["block its dates", "/blackouts", () => ({ propertyId: theirs.property.id, startDate: dayFromNow(1), endDate: dayFromNow(3) })],
    ["set a rate on it", "/rate-overrides", () => ({ propertyId: theirs.property.id, startDate: dayFromNow(1), endDate: dayFromNow(3), pricePerNightCents: 100_000 })],
  ])("does not let anybody %s from here", async (_case, path, body) => {
    const res = await send("POST", path, admin, body());
    expect([404, 422]).toContain(res.status);

    expect(await db.select().from(bookings)).toHaveLength(1);
    expect(await db.select().from(propertyBlackouts)).toHaveLength(1);
    expect(await db.select().from(propertyRateOverrides)).toHaveLength(1);
  });

  it("does not attach the other host's amenity to a home here", async () => {
    const mine = await makeProperty();

    const res = await send("PUT", `/properties/${mine.id}/amenities`, admin, { amenityIds: [theirs.amenity.id] });

    expect(res.status).toBe(422);
  });

  it("changed nothing of theirs along the way", async () => {
    await send("PATCH", `/properties/${theirs.property.id}`, admin, { title: "Mine now" });
    await send("DELETE", `/properties/${theirs.property.id}`, admin);
    await send("POST", `/bookings/${theirs.booking.id}/cancel`, admin, {});

    const [property] = await db.select().from(properties).where(eq(properties.id, theirs.property.id));
    const [booking] = await db.select().from(bookings).where(eq(bookings.id, theirs.booking.id));
    expect(property.title).toBe("Their villa");
    expect(booking.status).toBe("pending_payment");
    expect(await db.select().from(refunds)).toEqual([]);
  });

  describe("a guest who stays with both", () => {
    it("has one login and separate trips", async () => {
      const here = await send("GET", "/bookings", guest);
      const there = await send("GET", "/bookings", guest, undefined, other);

      expect((await here.json()).data).toEqual([]);
      expect((await there.json()).data).toHaveLength(1);
    });
  });

  describe("paying", () => {
    /** The consumer key in a request for a token. */
    const keyOf = (auth: string) => Buffer.from(auth.replace("Basic ", ""), "base64").toString().split(":")[0];

    /** Safaricom, answering everything, and keeping what it was asked. */
    function safaricom() {
      const asked: { url: string; auth: string; body: Record<string, unknown> }[] = [];
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string>).Authorization;
        asked.push({
          url,
          auth,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        const answer = url.includes("/oauth/")
          // A token of the account's own, so that using another's shows.
          ? { access_token: `for-${keyOf(auth)}`, expires_in: "3599" }
          : url.includes("stkpushquery")
            ? { ResultCode: "0", ResultDesc: "Paid" }
            : { MerchantRequestID: "mr-1", CheckoutRequestID: "ws_CO_1", ResponseCode: "0" };
        return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
      }));
      return asked;
    }

    async function bookAndPay(host: TestHost) {
      const property = await makeProperty({ hostId: host.id });
      const booked = await send("POST", "/bookings", guest, {
        propertyId: property.id,
        checkIn: dayFromNow(60),
        checkOut: dayFromNow(62),
        guestCount: 1,
      }, host);
      const booking = await booked.json();
      const paid = await send("POST", `/bookings/${booking.id}/pay`, guest, { phoneNumber: "0712345678" }, host);
      expect(paid.status).toBe(202);
      return booking as { id: string; totalAmountCents: number };
    }

    function callback(token: string, amountKes: number) {
      return app.request(`/mpesa/callback/${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          Body: {
            stkCallback: {
              MerchantRequestID: "mr-1",
              CheckoutRequestID: "ws_CO_1",
              ResultCode: 0,
              ResultDesc: "Paid",
              CallbackMetadata: { Item: [
                { Name: "Amount", Value: amountKes },
                { Name: "MpesaReceiptNumber", Value: "SDJ4H2K1LP" },
              ] },
            },
          },
        }),
      });
    }

    it("asks Safaricom to send the result to this host's own address", async () => {
      const asked = safaricom();
      await bookAndPay(testHost);

      const push = asked.find(a => a.url.includes("processrequest"))!;
      expect(push.body.CallBackURL).toBe(`https://example.test/mpesa/callback/${testHost.mpesaCallbackToken}`);
    });

    it("charges, and asks about the payment, on each host's own account", async () => {
      const accounts = [
        { host: testHost, shortcode: "111111", name: "mine" },
        { host: other, shortcode: "222222", name: "theirs" },
      ];
      for (const { host, shortcode, name } of accounts) {
        await db.update(hosts).set({
          mpesaShortcode: shortcode,
          mpesaCredentials: sealCredentials({ consumerKey: name, consumerSecret: `${name}-secret`, passkey: `${name}-passkey` }),
        }).where(eq(hosts.id, host.id));
      }

      for (const { host, shortcode, name } of accounts) {
        const asked = safaricom();
        const booking = await bookAndPay(host);
        await callback(host.mpesaCallbackToken!, booking.totalAmountCents / 100);

        // Both hosts' requests carry the same ids here, so the second push would
        // be refused as a repeat of the first.
        await db.update(payments).set({ checkoutRequestId: null }).where(eq(payments.bookingId, booking.id));

        const calls = asked.filter(a => !a.url.includes("/oauth/"));
        expect(calls.map(a => a.url.split("/").at(-1))).toEqual(["processrequest", "query"]);
        for (const { auth, body } of calls) {
          expect(auth).toBe(`Bearer for-${name}`);
          expect(body.BusinessShortCode).toBe(shortcode);
          expect(Buffer.from(String(body.Password), "base64").toString())
            .toBe(`${shortcode}${name}-passkey${body.Timestamp}`);
        }
      }
    });

    it("ignores a result that arrives at another host's address", async () => {
      safaricom();
      const booking = await bookAndPay(testHost);
      const amount = booking.totalAmountCents / 100;

      expect((await callback(other.mpesaCallbackToken!, amount)).status).toBe(200);
      let [row] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
      expect(row.status).toBe("pending_payment");

      // The same result at the right address does settle it.
      expect((await callback(testHost.mpesaCallbackToken!, amount)).status).toBe(200);
      [row] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
      expect(row.status).toBe("confirmed");
    });

    it("signs the guest's emails as the host they booked with", async () => {
      safaricom();
      const booking = await bookAndPay(other);
      sentEmails.length = 0;
      await callback(other.mpesaCallbackToken!, booking.totalAmountCents / 100);

      expect(sentEmails.length).toBeGreaterThan(0);
      for (const mail of sentEmails) {
        expect(mail.replyTo).toBe("hello@diani.test");
        expect(mail.body).toContain("Diani Villas");
        expect(mail.body).not.toContain(testHost.name);
      }
    });

    it("tells a guest plainly when this host does not take M-Pesa yet", async () => {
      const asked = safaricom();
      const fresh = await makeHost({ takesMpesa: false });
      const property = await makeProperty({ hostId: fresh.id });
      const stay = {
        propertyId: property.id,
        checkIn: dayFromNow(60),
        checkOut: dayFromNow(62),
        guestCount: 1,
      };

      // A new booking would hold nights nobody can pay for.
      const refused = await send("POST", "/bookings", guest, stay, fresh);
      expect(refused.status).toBe(409);
      expect((await refused.json()).message).toMatch(/not taking bookings online at the moment/);
      expect(await db.select().from(bookings).where(eq(bookings.hostId, fresh.id))).toEqual([]);

      // One the host already has cannot be paid for either.
      const [booking] = await db.insert(bookings).values({
        ...stay,
        hostId: fresh.id,
        guestId: guest.id,
        totalAmountCents: 100_000,
      }).returning();
      const res = await send("POST", `/bookings/${booking.id}/pay`, guest, { phoneNumber: "0712345678" }, fresh);

      expect(res.status).toBe(409);
      expect((await res.json()).message).toMatch(/not taking M-Pesa payments yet/);
      expect(asked).toEqual([]);
      expect(await db.select().from(payments).where(eq(payments.hostId, fresh.id))).toEqual([]);
    });
  });
});
