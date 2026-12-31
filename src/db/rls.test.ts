import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import db, { appDb, appPool, authPool, pool } from "@/db";
import { amenities, bookings, hostAddresses, hosts, memberships, payments, properties, propertyAmenities, propertyBlackouts, propertyImages, propertyRateOverrides, refunds, reviews, subscriptionPayments, TENANT_TABLES } from "@/db/schema";
import { isCheckViolation, isForeignKeyViolation, isUniqueViolation, pgConstraintName, pgErrorCode } from "@/lib/db-errors";
import { addMembership, dayFromNow, makeHost, makeProperty, nextEmail, nextPhone, resetDb, scopeOf, signIn, signUpWithEmail, testHost } from "@/test/helpers";

/**
 * Row-level security, asserted against the database rather than the app.
 *
 * Everything else in the suite reaches Postgres through handlers that chose the
 * host correctly. These tests connect as the runtime role and forget to, or try
 * to write across the line, and require Postgres itself to refuse. That is what
 * the policies are for: surviving code that forgot them.
 */

/** Postgres reports a policy refusal, and a missing privilege, as this. */
const INSUFFICIENT_PRIVILEGE = "42501";

async function errorFrom(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  }
  catch (err) {
    return err;
  }
  throw new Error("Expected this to be refused, but it succeeded");
}

describe("row-level security", () => {
  beforeEach(async () => {
    await resetDb();
  });

  describe("the configuration that makes it real", () => {
    it.each([
      ["rentals_app", appPool],
      ["rentals_auth", authPool],
    ])("connects %s as neither superuser nor BYPASSRLS", async (role, connection) => {
      // A superuser ignores policies outright, and FORCE does not change that.
      // Were this to connect as `rentals`, every other test here would be
      // vacuous while still going green.
      const { rows } = await connection.query(
        "SELECT usename, usesuper, usebypassrls FROM pg_user WHERE usename = current_user",
      );

      expect(rows[0]).toEqual({ usename: role, usesuper: false, usebypassrls: false });
    });

    it("connects the owner as a role that CAN bypass the policies", async () => {
      // The one that catches a bad deploy. FORCE applies the policies to a
      // table's owner too, so on a managed provider whose default role is not a
      // superuser the operator would list no hosts and nothing would say why.
      const { rows } = await pool.query<{ usesuper: boolean; usebypassrls: boolean }>(
        "SELECT usesuper, usebypassrls FROM pg_user WHERE usename = current_user",
      );

      expect(
        rows[0].usesuper || rows[0].usebypassrls,
        "DATABASE_URL's role must be SUPERUSER or have BYPASSRLS",
      ).toBe(true);
    });

    it("has the policies enabled AND forced on every host table", async () => {
      const { rows } = await pool.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = ANY($1) AND relkind = 'r'`,
        [["hosts", ...TENANT_TABLES]],
      );

      expect(rows).toHaveLength(TENANT_TABLES.length + 1);

      for (const row of rows) {
        expect(row.relrowsecurity, `${row.relname} has RLS enabled`).toBe(true);
        expect(row.relforcerowsecurity, `${row.relname} FORCEs RLS`).toBe(true);
      }
    });

    it("lists every table that carries host_id, each with a policy", async () => {
      // The realistic omission: somebody adds a table with the host_id the
      // conventions ask for, and forgets the policy.
      const { rows } = await pool.query<{ name: string; policies: number }>(`
        SELECT c.relname AS name,
               (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND a.attname = 'host_id' AND NOT a.attisdropped
      `);

      expect(rows.map(r => r.name).sort()).toEqual([...TENANT_TABLES].sort());
      expect(rows.filter(r => r.policies === 0)).toEqual([]);
    });

    it("carries host_id in every reference from one host table to another", async () => {
      // Foreign keys are checked as the table's owner, past the policies. One
      // on `property_id` alone would let a booking point at another host's home.
      const { rows } = await pool.query<{ child: string; name: string }>(`
        SELECT c.conrelid::regclass::text AS child, c.conname AS name
        FROM pg_constraint c
        WHERE c.contype = 'f'
          AND c.conrelid::regclass::text = ANY($1)
          AND c.confrelid::regclass::text = ANY($1)
          AND NOT EXISTS (
            SELECT 1 FROM unnest(c.conkey) AS k(attnum)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
            WHERE a.attname = 'host_id'
          )
      `, [[...TENANT_TABLES]]);

      expect(rows).toEqual([]);
    });
  });

  describe("reads", () => {
    /** One row in every table that carries a host, all of them this host's. */
    async function oneOfEverything(hostId: string) {
      const person = await signIn(nextPhone());
      const property = await makeProperty({ hostId });
      const ofHome = { hostId, propertyId: property.id };
      const [amenity] = await db.insert(amenities).values({ hostId, name: "Wi-Fi" }).returning();
      const [booking] = await db.insert(bookings).values({
        ...ofHome,
        guestId: person.id,
        checkIn: dayFromNow(10),
        checkOut: dayFromNow(12),
        guestCount: 1,
        totalAmountCents: 100_000,
      }).returning();
      const [payment] = await db.insert(payments).values({
        hostId,
        bookingId: booking.id,
        amountCents: 100_000,
        phoneNumber: "+254712345678",
        status: "success",
      }).returning();

      await addMembership(person.id, hostId);
      await db.insert(propertyAmenities).values({ ...ofHome, amenityId: amenity.id });
      await db.insert(propertyImages).values({ ...ofHome, url: "https://cdn.test/a.jpg", fileId: "a" });
      await db.insert(propertyBlackouts).values({ ...ofHome, startDate: dayFromNow(30), endDate: dayFromNow(32) });
      await db.insert(propertyRateOverrides).values({
        ...ofHome,
        startDate: dayFromNow(40),
        endDate: dayFromNow(42),
        pricePerNightCents: 900_000,
      });
      await db.insert(refunds).values({
        hostId,
        paymentId: payment.id,
        amountCents: 100_000,
        mpesaReference: "SDJ4H2K1LM",
        reason: "Guest cancelled",
        issuedBy: person.id,
      });
      await db.insert(reviews).values({ ...ofHome, bookingId: booking.id, guestId: person.id, rating: 5 });
      await db.insert(subscriptionPayments).values({
        hostId,
        phoneNumber: "+254712345678",
        months: 1,
        amountCents: 150_000,
        callbackToken: "theirs",
      });
    }

    it("shows every table's rows to their host, and to nobody else", async () => {
      // Not testHost: they are the one who must see nothing here.
      const other = await makeHost();
      await oneOfEverything(other.id);

      for (const table of TENANT_TABLES) {
        const rowsOf = sql`SELECT 1 FROM ${sql.identifier(table)} WHERE host_id = ${other.id}`;

        // Without this an empty table would pass, whatever its policy says.
        expect((await scopeOf(other).asHost(tx => tx.execute(rowsOf))).rows, `${table}, to its host`).toHaveLength(1);
        expect((await scopeOf().asHost(tx => tx.execute(rowsOf))).rows, `${table}, to another host`).toEqual([]);
        expect((await appDb.execute(rowsOf)).rows, `${table}, with no host set`).toEqual([]);
      }
      expect(await appDb.select({ id: hosts.id }).from(hosts), "hosts, with no host set").toEqual([]);
    });

    it("treats an empty setting as no host, not as an error", async () => {
      await makeProperty();

      await appDb.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('app.host_id', '', true)`);
        expect(await tx.select().from(properties)).toEqual([]);
      });
    });

    it("shows a host their own rows and nobody else's", async () => {
      const other = await makeHost();
      const mine = await makeProperty({ title: "Mine" });
      await makeProperty({ hostId: other.id, title: "Theirs" });

      const { asHost } = scopeOf();
      expect((await asHost(tx => tx.select().from(properties))).map(p => p.id)).toEqual([mine.id]);
      expect((await asHost(tx => tx.select({ id: hosts.id }).from(hosts))).map(h => h.id)).toEqual([testHost.id]);
    });

    it("does not leave the host behind on a pooled connection", async () => {
      await makeProperty();
      const { asHost } = scopeOf();
      expect(await asHost(tx => tx.select().from(properties))).toHaveLength(1);

      // A plain SET would survive the commit and hand the next request on this
      // connection the previous host's identity.
      expect(await appDb.select().from(properties)).toEqual([]);
    });
  });

  describe("writes", () => {
    it("refuses a row attributed to another host", async () => {
      const other = await makeHost();

      const err = await errorFrom(() => scopeOf().asHost(tx =>
        tx.insert(amenities).values({ hostId: other.id, name: "Planted" }),
      ));

      expect(pgErrorCode(err)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it("refuses a row when no host is set", async () => {
      const err = await errorFrom(() => appDb.insert(amenities).values({ hostId: testHost.id, name: "Orphan" }));

      expect(pgErrorCode(err)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it("refuses to hand a row over to another host", async () => {
      const other = await makeHost();
      const property = await makeProperty();

      const err = await errorFrom(() => scopeOf().asHost(tx =>
        tx.update(properties).set({ hostId: other.id }).where(eq(properties.id, property.id)),
      ));

      expect(pgErrorCode(err)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it("changes and deletes nothing of another host's, even by id", async () => {
      const other = await makeHost();
      const theirs = await makeProperty({ hostId: other.id, title: "Theirs" });
      const { asHost } = scopeOf();

      const changed = await asHost(tx =>
        tx.update(properties).set({ title: "Taken over" }).where(eq(properties.id, theirs.id)).returning());
      const deleted = await asHost(tx =>
        tx.delete(properties).where(eq(properties.id, theirs.id)).returning());

      expect(changed).toEqual([]);
      expect(deleted).toEqual([]);
      const [row] = await db.select().from(properties).where(eq(properties.id, theirs.id));
      expect(row.title).toBe("Theirs");
    });

    it.each(["hosts", "memberships", "bookings", "payments", "refunds", "reviews"])(
      "has no privilege to delete from %s, which is a record",
      async (table) => {
        const { rows } = await appPool.query<{ has: boolean }>(
          "SELECT has_table_privilege(current_user, $1, 'DELETE') AS has",
          [table],
        );
        expect(rows[0].has).toBe(false);
      },
    );

    it.each(["status", "subdomain"])("cannot change a host's own %s", async (column) => {
      // A suspended host must not be able to lift the suspension.
      const err = await errorFrom(() => scopeOf().asHost(tx =>
        tx.execute(sql`UPDATE hosts SET ${sql.identifier(column)} = 'active'`),
      ));

      expect(pgErrorCode(err)).toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  /**
   * On the OWNER connection, which no policy restrains, so only the composite
   * keys are left to refuse a row that joins two hosts.
   */
  describe("references across hosts", () => {
    async function twoHosts() {
      const other = await makeHost();
      const guest = await signIn(nextPhone());
      const mine = await makeProperty();
      const theirs = await makeProperty({ hostId: other.id });
      const [booking] = await db.insert(bookings).values({
        hostId: other.id,
        propertyId: theirs.id,
        guestId: guest.id,
        checkIn: dayFromNow(10),
        checkOut: dayFromNow(12),
        guestCount: 1,
        totalAmountCents: 100_000,
      }).returning();
      const [myBooking] = await db.insert(bookings).values({
        hostId: testHost.id,
        propertyId: mine.id,
        guestId: guest.id,
        checkIn: dayFromNow(10),
        checkOut: dayFromNow(12),
        guestCount: 1,
        totalAmountCents: 100_000,
      }).returning();
      const [payment] = await db.insert(payments).values({
        hostId: other.id,
        bookingId: booking.id,
        amountCents: 100_000,
        phoneNumber: "+254712345678",
        status: "success",
      }).returning();

      return { other, guest, mine, theirs, booking, myBooking, payment };
    }

    type Setup = Awaited<ReturnType<typeof twoHosts>>;

    it.each<[string, string, (tx: typeof db, s: Setup) => Promise<unknown>]>([
      ["a booking of another host's home", "bookings_property_fk", (tx, { theirs, guest }) => tx.insert(bookings).values({
        hostId: testHost.id,
        propertyId: theirs.id,
        guestId: guest.id,
        checkIn: dayFromNow(20),
        checkOut: dayFromNow(22),
        guestCount: 1,
        totalAmountCents: 100_000,
      })],
      ["a payment for another host's booking", "payments_booking_fk", (tx, { booking }) => tx.insert(payments).values({
        hostId: testHost.id,
        bookingId: booking.id,
        amountCents: 100_000,
        phoneNumber: "+254712345678",
      })],
      ["a refund of another host's payment", "refunds_payment_fk", (tx, { payment, guest }) => tx.insert(refunds).values({
        hostId: testHost.id,
        paymentId: payment.id,
        amountCents: 100_000,
        mpesaReference: "SDJ4H2K1LM",
        reason: "Not theirs to give",
        issuedBy: guest.id,
      })],
      ["a photo on another host's home", "property_images_property_fk", (tx, { theirs }) => tx.insert(propertyImages).values({
        hostId: testHost.id,
        propertyId: theirs.id,
        url: "https://cdn.test/a.jpg",
        fileId: "a",
      })],
      // Two keys, so each row breaks one of them: with both broken, losing
      // either would go unnoticed.
      ["a review of another host's booking", "reviews_booking_fk", (tx, { mine, booking, guest }) => tx.insert(reviews).values({
        hostId: testHost.id,
        propertyId: mine.id,
        bookingId: booking.id,
        guestId: guest.id,
        rating: 1,
      })],
      ["a review of another host's home", "reviews_property_fk", (tx, { theirs, myBooking, guest }) => tx.insert(reviews).values({
        hostId: testHost.id,
        propertyId: theirs.id,
        bookingId: myBooking.id,
        guestId: guest.id,
        rating: 1,
      })],
    ])("refuses %s", async (_case, constraint, write) => {
      const setup = await twoHosts();
      const err = await errorFrom(() => write(db, setup));

      expect(isForeignKeyViolation(err)).toBe(true);
      expect(pgConstraintName(err)).toBe(constraint);
    });

    it("refuses another host's amenity on one's own home", async () => {
      const { other, mine } = await twoHosts();
      const [theirs] = await db.insert(amenities).values({ hostId: other.id, name: "Wi-Fi" }).returning();

      const err = await errorFrom(() => db.insert(propertyAmenities)
        .values({ hostId: testHost.id, propertyId: mine.id, amenityId: theirs.id }));

      expect(isForeignKeyViolation(err)).toBe(true);
    });
  });

  /** What a host may see about themselves and must not be able to change. */
  describe("what is decided for a host", () => {
    it.each([
      ["their address", { subdomain: "mine-now" }],
      ["their status", { status: "active" as const }],
      ["the days they have paid for", { paidUntil: "2099-01-01" }],
    ])("does not let the app role change %s", async (_case, change) => {
      const err = await errorFrom(() =>
        scopeOf().asHost(tx => tx.update(hosts).set(change).where(eq(hosts.id, testHost.id))));

      expect(pgErrorCode(err)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it.each([
      ["claim an address", () => scopeOf().asHost(tx =>
        tx.insert(hostAddresses).values({ hostId: testHost.id, subdomain: "extra" }))],
      ["give one up", () => scopeOf().asHost(tx => tx.delete(hostAddresses))],
      ["record a payment to us", () => scopeOf().asHost(tx =>
        tx.insert(subscriptionPayments).values({
          hostId: testHost.id,
          phoneNumber: "+254712345678",
          months: 1,
          amountCents: 150_000,
          status: "success",
          callbackToken: "made-up",
        }))],
      ["mark one as paid", () => scopeOf().asHost(tx =>
        tx.update(subscriptionPayments).set({ status: "success" }))],
      ["read where its result is sent", () => scopeOf().asHost(tx =>
        tx.select({ token: subscriptionPayments.callbackToken }).from(subscriptionPayments))],
    ])("does not let the app role %s", async (_case, attempt) => {
      expect(pgErrorCode(await errorFrom(attempt))).toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  describe("the addresses hosts have had", () => {
    const addressesOf = async (hostId: string) =>
      (await db.select().from(hostAddresses).where(eq(hostAddresses.hostId, hostId)))
        .map(row => row.subdomain)
        .sort();

    it("are kept without anybody having to", async () => {
      const old = testHost.subdomain;
      await db.update(hosts).set({ subdomain: "a-new-one" }).where(eq(hosts.id, testHost.id));

      expect(await addressesOf(testHost.id)).toEqual(["a-new-one", old].sort());
    });

    it("are never another host's, even past the app's own checks", async () => {
      const old = testHost.subdomain;
      await db.update(hosts).set({ subdomain: "a-new-one" }).where(eq(hosts.id, testHost.id));

      expect(isUniqueViolation(await errorFrom(() => makeHost({ subdomain: old })))).toBe(true);
      const other = await makeHost();
      expect(isUniqueViolation(await errorFrom(() =>
        db.update(hosts).set({ subdomain: old }).where(eq(hosts.id, other.id))))).toBe(true);
    });
  });

  describe("accounts, which belong to no host", () => {
    it.each([
      "SELECT token FROM session",
      "SELECT password FROM account",
      "SELECT value FROM verification",
      "SELECT role FROM \"user\"",
    ])("refuses the app role: %s", async (statement) => {
      const err = await errorFrom(() => appPool.query(statement));

      expect(pgErrorCode(err)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it("lets the app role see who a guest is", async () => {
      const email = nextEmail();
      const person = await signUpWithEmail(email, "correct-horse-battery", "Achieng Otieno");

      const { rows } = await appPool.query(
        "SELECT id, name, email FROM \"user\" WHERE id = $1",
        [person.id],
      );

      expect(rows).toEqual([{ id: person.id, name: "Achieng Otieno", email }]);
    });

    it("gives the app role no write on accounts at all", async () => {
      for (const table of ["user", "session", "account", "verification"]) {
        for (const privilege of ["INSERT", "UPDATE", "DELETE"]) {
          const { rows } = await appPool.query<{ has: boolean }>(
            "SELECT has_table_privilege(current_user, $1, $2) AS has",
            [`"${table}"`, privilege],
          );
          expect(rows[0].has, `rentals_app has ${privilege} on ${table}`).toBe(false);
        }
      }
    });

    it("gives the auth role nothing on any host table", async () => {
      for (const table of ["hosts", ...TENANT_TABLES]) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const { rows } = await authPool.query<{ has: boolean }>(
            "SELECT has_table_privilege(current_user, $1, $2) AS has",
            [table, privilege],
          );
          expect(rows[0].has, `rentals_auth has ${privilege} on ${table}`).toBe(false);
        }
      }
    });
  });

  /** `$type<>()` binds this codebase only, so Postgres is told the values too. */
  describe("values the types promise", () => {
    it("refuses a host status nothing here would recognise", async () => {
      const err = await errorFrom(() => db.update(hosts).set({ status: "paused" as never }));

      expect(isCheckViolation(err)).toBe(true);
      expect(pgConstraintName(err)).toBe("hosts_status_known");
    });

    it("refuses a role nothing here would recognise", async () => {
      const person = await signIn(nextPhone());
      const err = await errorFrom(() => db.insert(memberships)
        .values({ hostId: testHost.id, userId: person.id, role: "owner" as never }));

      expect(isCheckViolation(err)).toBe(true);
      expect(pgConstraintName(err)).toBe("memberships_role_known");
    });

    it.each([
      ["a colour that is something else", { brandColour: "red;}" }, "hosts_brand_colour_is_hex"],
      ["half a logo", { logoUrl: "https://example.test/logo.png" }, "hosts_logo_all_or_none"],
      ["a till with no store", {
        mpesaTill: "5123456",
        mpesaShortcode: null,
        mpesaCredentials: null,
        mpesaCallbackToken: null,
      }, "hosts_mpesa_till_with_store"],
    ])("refuses %s", async (_case, values, constraint) => {
      const err = await errorFrom(() => db.update(hosts).set(values));

      expect(pgConstraintName(err)).toBe(constraint);
    });

    it("refuses an M-Pesa account that is only partly filled in", async () => {
      const err = await errorFrom(() => db.update(hosts).set({ mpesaCredentials: null }));

      expect(isCheckViolation(err)).toBe(true);
    });
  });
});
