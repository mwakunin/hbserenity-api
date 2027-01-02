import { relations, sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { account, session, user, verification } from "./auth-schema";

// Re-exported so the rest of the app can `import { user } from "./schema"`
// alongside everything else, without caring that identity tables live in a
// separate Better-Auth-generated file.
export { account, session, user, verification };

// ---------------------------------------------------------------------------
// Shared column builders
// ---------------------------------------------------------------------------

// `.$onUpdate` is what actually makes updated_at move — `.defaultNow()` alone
// freezes it at insert time.
function updatedAt() {
  return timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
}

function createdAt() {
  return timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
}

/**
 * Money is stored as integer cents. M-Pesa only transacts whole shillings, so
 * every amount must be divisible by 100 — enforced in the database so a seed
 * script, migration or manual SQL can't sneak a bad row past the Zod layer.
 */
function wholeShillings(name: string, column: unknown) {
  return check(name, sql`${column} % 100 = 0 AND ${column} >= 0`);
}

/**
 * Restricts a text column to a known set of values.
 *
 * `.$type<>()` constrains what this codebase can assign and nothing else, so a
 * seed or a hand-run correction could store a status that every switch falls
 * through. A CHECK rather than a pgEnum because these sets change with the
 * product, and a CHECK is dropped and re-added in one ordinary migration.
 */
function oneOf(name: string, column: unknown, values: readonly string[]) {
  // `sql.raw`, because a constraint has to carry the values themselves and not
  // bind parameters. Every set is written in this file; the test keeps it so.
  for (const value of values) {
    if (!/^[a-z_]+$/.test(value))
      throw new Error(`oneOf(${name}): unexpected value ${JSON.stringify(value)}`);
  }

  return check(name, sql`${column} IN (${sql.raw(values.map(v => `'${v}'`).join(", "))})`);
}

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const propertyTypeEnum = pgEnum("property_type", [
  "apartment",
  "house",
  "villa",
  "cottage",
  "studio",
  "guesthouse",
]);

export const propertyStatusEnum = pgEnum("property_status", [
  "draft",
  "active",
  "inactive",
]);

export const bookingStatusEnum = pgEnum("booking_status", [
  "pending_payment",
  "confirmed",
  "cancelled",
  "completed",
]);

export const paymentStatusEnum = pgEnum("payment_status", [
  "pending",
  "success",
  "failed",
  "timeout",
]);

// ---------------------------------------------------------------------------
// Identity (user, session, account, verification) lives in ./auth-schema.ts,
// owned by Better Auth. Domain tables below reference `user.id` directly —
// no separate app-level users table.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Hosts
//
// Each host is a separate business on the platform, with their own address,
// listings, guests' bookings and money. Every table below carries `host_id`,
// and row-level security (migration 0017) keeps one host's rows from another.
//
// Policies do NOT constrain foreign keys: Postgres checks a reference as the
// table's owner, so a booking whose own `host_id` is right could still point at
// another host's property. That is why children reference `(host_id, id)` rather
// than `id`, and why parents carry a unique on the pair. It is redundant
// against the primary key, and it makes the mistake unrepresentable.
// ---------------------------------------------------------------------------

export const HOST_STATUSES = ["trial", "active", "suspended"] as const;
export type HostStatus = typeof HOST_STATUSES[number];

export const MEMBERSHIP_ROLES = ["admin"] as const;
export type MembershipRole = typeof MEMBERSHIP_ROLES[number];

export const hosts = pgTable(
  "hosts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The business's name, as guests know it. */
    name: text("name").notNull(),
    /**
     * Their address now: `serenity` in `serenity.example.co.ke`. The ones they
     * had before are in `host_addresses`, along with this one.
     */
    subdomain: text("subdomain").notNull().unique(),
    phone: text("phone"),
    email: text("email"),
    /** Their logo, and ImageKit's id for it: the only way to delete the file. */
    logoUrl: text("logo_url"),
    logoFileId: text("logo_file_id"),
    /** `#rrggbb`, lowercase. Null is the product's own colour. */
    brandColour: text("brand_colour"),
    /** `suspended` takes the site down. Safaricom's results are still recorded. */
    status: text("status").$type<HostStatus>().notNull().default("trial"),

    /**
     * The last day the host has paid us for, or their trial covers. Null means
     * they are not charged, which is every host from before there was a charge.
     *
     * Not in `rentals_app`'s grant: a host cannot extend their own.
     */
    paidUntil: date("paid_until", { mode: "string" }),

    /**
     * Who opened the site themselves, which is limited per person. Null when the
     * operator did. It says nothing about who runs it: that is `memberships`.
     */
    openedBy: text("opened_by").references(() => user.id, { onDelete: "set null" }),

    // Guests pay each host directly, on the host's own number. Money never
    // passes through the platform's account.
    /** Their paybill or, when they take payment on a till, its store number. */
    mpesaShortcode: text("mpesa_shortcode"),
    /** The Buy Goods till guests pay. Null when they pay the paybill itself. */
    mpesaTill: text("mpesa_till"),
    /** The Daraja keys, encrypted (lib/crypto.ts). Never returned by any route. */
    mpesaCredentials: text("mpesa_credentials"),
    /**
     * This host's own segment of the address Safaricom posts results to.
     *
     * A callback has no session and no subdomain, and everything in its body is
     * supplied by whoever sent it, so which host it belongs to comes from this:
     * 256 random bits that only Safaricom is given.
     */
    mpesaCallbackToken: text("mpesa_callback_token").unique(),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  table => [
    oneOf("hosts_status_known", table.status, HOST_STATUSES),
    check("hosts_name_not_blank", sql`length(trim(${table.name})) > 0`),
    // Half a configuration would take a guest as far as the PIN prompt and
    // then fail.
    check(
      "hosts_mpesa_all_or_none",
      sql`(${table.mpesaShortcode} IS NULL) = (${table.mpesaCredentials} IS NULL)
        AND (${table.mpesaShortcode} IS NULL) = (${table.mpesaCallbackToken} IS NULL)`,
    ),
    check(
      "hosts_mpesa_till_with_store",
      sql`${table.mpesaTill} IS NULL OR ${table.mpesaShortcode} IS NOT NULL`,
    ),
    check(
      "hosts_logo_all_or_none",
      sql`(${table.logoUrl} IS NULL) = (${table.logoFileId} IS NULL)`,
    ),
    // It is written into every page's styles, so nothing but a colour may be here.
    check(
      "hosts_brand_colour_is_hex",
      sql`${table.brandColour} IS NULL OR ${table.brandColour} ~ '^#[0-9a-f]{6}$'`,
    ),
  ],
);

/**
 * Every address a host has or has had, the present one included.
 *
 * An old address leads to the new one, because it is still on business cards
 * and in guests' bookmarks. So it is never given to another host, who would
 * receive the first one's guests: the primary key is what refuses that.
 *
 * Filled by a trigger on `hosts` (migration 0018), so no code has to remember
 * to, and the one row `hosts.subdomain` names is always here.
 */
export const hostAddresses = pgTable(
  "host_addresses",
  {
    subdomain: text("subdomain").primaryKey(),
    hostId: uuid("host_id").notNull().references(() => hosts.id),
    createdAt: createdAt(),
  },
  table => [index("host_addresses_host_idx").on(table.hostId)],
);

/**
 * What hosts pay us, by M-Pesa to the platform's own number.
 *
 * Apart from `payments`, which is guests paying hosts: different payer,
 * different account, and here the host may only look. `rentals_app` can read
 * this and never write it, so no route a host reaches can mark one paid.
 */
export const subscriptionPayments = pgTable(
  "subscription_payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull().references(() => hosts.id),
    phoneNumber: text("phone_number").notNull(),
    months: integer("months").notNull(),
    /** What it came to when they paid: the price may change later. */
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("KES"),
    status: paymentStatusEnum("status").notNull().default("pending"),
    /**
     * This payment's own segment of the address its result is posted to. It is
     * what says which payment a callback is about, and only Safaricom is given
     * it, so it is never returned.
     */
    callbackToken: text("callback_token").notNull().unique(),
    checkoutRequestId: text("checkout_request_id").unique(),
    merchantRequestId: text("merchant_request_id"),
    mpesaReceiptNumber: text("mpesa_receipt_number"),
    resultCode: integer("result_code"),
    resultDesc: text("result_desc"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  table => [
    index("subscription_payments_host_idx").on(table.hostId),
    wholeShillings("subscription_payments_amount_whole", table.amountCents),
    check("subscription_payments_months_range", sql`${table.months} BETWEEN 1 AND 12`),
    // Two taps on "Pay" must not put two PIN prompts on one phone.
    uniqueIndex("subscription_payments_one_pending_per_host")
      .on(table.hostId)
      .where(sql`${table.status} = 'pending'`),
  ],
);

/**
 * Who runs which host's business.
 *
 * Here rather than on `user`, because one login covers every address: the same
 * person may run one host's homes and be a guest at another's. `user.role` only
 * says whether they operate the platform itself. A guest needs no membership.
 */
export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull().references(() => hosts.id),
    // text, not uuid — matches Better Auth's user.id
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<MembershipRole>().notNull(),
    isActive: boolean("is_active").notNull().default(true),
    /**
     * The last email they were sent about the host's plan, as
     * `<paid_until>:<notice>`, so each goes once. Theirs and not the host's: one
     * address that fails must not have everybody else written to again.
     */
    billingNotice: text("billing_notice"),
    createdAt: createdAt(),
  },
  table => [
    unique("memberships_user_host_role_key").on(table.userId, table.hostId, table.role),
    oneOf("memberships_role_known", table.role, MEMBERSHIP_ROLES),
  ],
);

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

export const properties = pgTable(
  "properties",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull().references(() => hosts.id),
    title: text("title").notNull(),
    description: text("description").notNull(),
    propertyType: propertyTypeEnum("property_type").notNull(),
    status: propertyStatusEnum("status").notNull().default("draft"),

    // Location — Kenya doesn't map cleanly onto postal codes, so county/town
    // carries the search/filtering weight; lat/lng powers map view.
    county: text("county").notNull(),
    town: text("town").notNull(),
    address: text("address"),
    // double precision carries ~15 significant digits — far more than the ~7
    // needed for centimetre accuracy, and unlike text it can be compared,
    // bounding-boxed and distance-sorted.
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),

    maxGuests: integer("max_guests").notNull(),
    bedrooms: integer("bedrooms").notNull(),
    bathrooms: integer("bathrooms").notNull(),
    beds: integer("beds").notNull(),

    // Money stored as integer lowest-denomination units (cents) — never float.
    pricePerNightCents: integer("price_per_night_cents").notNull(),
    /**
     * Optional Friday/Saturday rate. Null means weekends cost the same as
     * any other night. A recurring rule rather than a date range, which is
     * why it lives here instead of in property_rate_overrides.
     */
    weekendPriceCents: integer("weekend_price_cents"),
    cleaningFeeCents: integer("cleaning_fee_cents").notNull().default(0),
    currency: text("currency").notNull().default("KES"),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  table => [
    unique("properties_host_id_id_key").on(table.hostId, table.id),
    index("properties_location_idx").on(table.county, table.town),
    index("properties_status_idx").on(table.status),
    wholeShillings("properties_price_per_night_whole", table.pricePerNightCents),
    wholeShillings("properties_cleaning_fee_whole", table.cleaningFeeCents),
    check(
      "properties_weekend_price_whole",
      sql`${table.weekendPriceCents} IS NULL OR (${table.weekendPriceCents} % 100 = 0 AND ${table.weekendPriceCents} >= 0)`,
    ),
    // `bedrooms` counts separate enclosed sleeping rooms, so 0 is legitimate
    // (a studio or bedsitter). `bathrooms` may be 0 where ablutions are
    // shared. `beds` is places to sleep and is never 0 — a listing with
    // maxGuests > 0 and nowhere to sleep is not bookable.
    check(
      "properties_capacity_positive",
      sql`${table.maxGuests} > 0 AND ${table.bedrooms} >= 0 AND ${table.bathrooms} >= 0 AND ${table.beds} >= 1`,
    ),
    // Keeps propertyType and bedrooms from contradicting each other: a studio
    // is by definition one open room, anything else has at least one bedroom.
    check(
      "properties_bedrooms_match_type",
      sql`(${table.propertyType} = 'studio' AND ${table.bedrooms} = 0)
        OR (${table.propertyType} <> 'studio' AND ${table.bedrooms} >= 1)`,
    ),
    check(
      "properties_latitude_range",
      sql`${table.latitude} IS NULL OR (${table.latitude} BETWEEN -90 AND 90)`,
    ),
    check(
      "properties_longitude_range",
      sql`${table.longitude} IS NULL OR (${table.longitude} BETWEEN -180 AND 180)`,
    ),
  ],
);

export const propertyImages = pgTable(
  "property_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    propertyId: uuid("property_id").notNull(),
    url: text("url").notNull(),
    /**
     * ImageKit's own id for the file.
     *
     * Required, and the only way to delete the stored file: without it a
     * removed image leaves a copy on the CDN forever, billed and unreferenced.
     * Unique because one uploaded file belongs to one listing — re-submitting
     * the same upload is a duplicate, not a second photo.
     */
    fileId: text("file_id").notNull(),
    order: integer("order").notNull().default(0),
    isCover: boolean("is_cover").notNull().default(false),
    createdAt: createdAt(),
  },
  table => [
    foreignKey({
      name: "property_images_property_fk",
      columns: [table.hostId, table.propertyId],
      foreignColumns: [properties.hostId, properties.id],
    }).onDelete("cascade"),
    index("property_images_property_idx").on(table.propertyId),
    uniqueIndex("property_images_file_id_idx").on(table.fileId),
    /**
     * At most one cover per property. Two covers has no defined answer — the
     * listing picks whichever row sorts first — and a check-then-update cannot
     * prevent it, since two concurrent requests both read "no other cover".
     */
    uniqueIndex("property_images_one_cover_idx")
      .on(table.propertyId)
      .where(sql`${table.isCover}`),
  ],
);

// ---------------------------------------------------------------------------
// Blackouts — dates the host takes off the market (maintenance, personal use,
// a booking taken off-platform). Without this, blocking dates means faking a
// booking. Availability must consider bookings AND blackouts.
// ---------------------------------------------------------------------------

export const propertyBlackouts = pgTable(
  "property_blackouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    propertyId: uuid("property_id").notNull(),
    // Half-open [startDate, endDate): endDate is the first available day again,
    // matching booking check-in/check-out semantics.
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    reason: text("reason"),
    createdAt: createdAt(),
  },
  table => [
    foreignKey({
      name: "property_blackouts_property_fk",
      columns: [table.hostId, table.propertyId],
      foreignColumns: [properties.hostId, properties.id],
    }).onDelete("cascade"),
    index("property_blackouts_property_idx").on(table.propertyId),
    check("property_blackouts_dates_valid", sql`${table.endDate} > ${table.startDate}`),
  ],
);

// ---------------------------------------------------------------------------
// Seasonal rates — a nightly price for a date range, overriding the
// property's base and weekend rates. One flat rate is a poor fit for Kenyan
// STR: Diani high season and Nairobi weekday-business rates differ sharply.
// ---------------------------------------------------------------------------

export const propertyRateOverrides = pgTable(
  "property_rate_overrides",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    propertyId: uuid("property_id").notNull(),
    // Half-open [startDate, endDate), matching bookings and blackouts, so a
    // season ending the 1st does not also price the 1st.
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    pricePerNightCents: integer("price_per_night_cents").notNull(),
    /** Shown to admins, e.g. "December high season". */
    label: text("label"),
    createdAt: createdAt(),
  },
  table => [
    foreignKey({
      name: "property_rate_overrides_property_fk",
      columns: [table.hostId, table.propertyId],
      foreignColumns: [properties.hostId, properties.id],
    }).onDelete("cascade"),
    index("property_rate_overrides_property_idx").on(table.propertyId),
    check("property_rate_overrides_dates_valid", sql`${table.endDate} > ${table.startDate}`),
    wholeShillings("property_rate_overrides_price_whole", table.pricePerNightCents),
    // Overlapping ranges would make a night's price ambiguous. Enforced by an
    // EXCLUDE constraint in a hand-written migration, as for blackouts.
  ],
);

// ---------------------------------------------------------------------------
// Amenities (many-to-many)
// ---------------------------------------------------------------------------

// Each host has their own list, filled in when they join (lib/amenities.ts),
// so what one host adds never appears on another's form.
export const amenities = pgTable(
  "amenities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull().references(() => hosts.id),
    name: text("name").notNull(),
    icon: text("icon"),
  },
  table => [
    unique("amenities_host_id_id_key").on(table.hostId, table.id),
    unique("amenities_host_name_key").on(table.hostId, table.name),
  ],
);

export const propertyAmenities = pgTable(
  "property_amenities",
  {
    hostId: uuid("host_id").notNull(),
    propertyId: uuid("property_id").notNull(),
    amenityId: uuid("amenity_id").notNull(),
  },
  table => [
    foreignKey({
      name: "property_amenities_property_fk",
      columns: [table.hostId, table.propertyId],
      foreignColumns: [properties.hostId, properties.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "property_amenities_amenity_fk",
      columns: [table.hostId, table.amenityId],
      foreignColumns: [amenities.hostId, amenities.id],
    }).onDelete("cascade"),
    uniqueIndex("property_amenities_pk").on(table.propertyId, table.amenityId),
  ],
);

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    propertyId: uuid("property_id").notNull(),
    guestId: text("guest_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),

    // Calendar dates, not instants. A stay is "27 Aug -> 30 Aug" plus a
    // property-level check-in time; as timestamptz the date shifts across
    // timezones and the nights count drifts. `date` also lets the overlap
    // exclusion constraint use daterange directly.
    checkIn: date("check_in", { mode: "string" }).notNull(),
    checkOut: date("check_out", { mode: "string" }).notNull(),

    guestCount: integer("guest_count").notNull(),
    status: bookingStatusEnum("status").notNull().default("pending_payment"),

    // Snapshot the price at booking time — property pricing can change later,
    // this must not.
    totalAmountCents: integer("total_amount_cents").notNull(),
    currency: text("currency").notNull().default("KES"),

    /**
     * Why the stay ended before it happened.
     *
     * A cancelled booking with no trail is unarguable after the fact: a guest
     * and a host who each remember it differently have nothing to check, and a
     * paid cancellation is exactly when that dispute is worth money. `cancelledBy`
     * records which side did it, which is the part that actually settles the
     * argument.
     */
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancellationReason: text("cancellation_reason"),
    // text, not uuid — user.id is text. See the note in auth-schema.ts.
    // set null rather than cascade: losing the account must not erase the
    // record that the booking was cancelled.
    cancelledBy: text("cancelled_by").references(() => user.id, { onDelete: "set null" }),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  table => [
    unique("bookings_host_id_id_key").on(table.hostId, table.id),
    foreignKey({
      name: "bookings_property_fk",
      columns: [table.hostId, table.propertyId],
      foreignColumns: [properties.hostId, properties.id],
    }).onDelete("restrict"),
    index("bookings_property_idx").on(table.propertyId),
    index("bookings_guest_idx").on(table.guestId),
    index("bookings_dates_idx").on(table.checkIn, table.checkOut),
    check("bookings_dates_valid", sql`${table.checkOut} > ${table.checkIn}`),
    check("bookings_guest_count_positive", sql`${table.guestCount} > 0`),
    /**
     * The timestamp and the status cannot disagree.
     *
     * Without this a row can be `cancelled` with no record of when, or carry a
     * cancellation date while still being live — and the attention list, which
     * pairs a successful payment with a cancelled booking, would be reading a
     * state nobody can date.
     */
    check(
      "bookings_cancelled_at_matches_status",
      sql`(${table.status} = 'cancelled') = (${table.cancelledAt} IS NOT NULL)`,
    ),
    wholeShillings("bookings_total_amount_whole", table.totalAmountCents),
    // NOTE: the real double-booking guard is an EXCLUDE USING gist constraint
    // that drizzle-kit cannot express. It lives in a hand-written migration —
    // see src/db/migrations/*_booking_overlap_constraints.sql. Do not rely on
    // the service-layer pre-check alone.
  ],
);

// ---------------------------------------------------------------------------
// Payments — separate from bookings to keep a full retry/audit trail of
// every M-Pesa STK push attempt, not just the booking's final state.
// ---------------------------------------------------------------------------

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    bookingId: uuid("booking_id").notNull(),
    provider: text("provider").notNull().default("mpesa"),
    phoneNumber: text("phone_number").notNull(),
    amountCents: integer("amount_cents").notNull(),
    status: paymentStatusEnum("status").notNull().default("pending"),

    /**
     * Set immediately BEFORE the STK push is sent, so a prompt that may be
     * live is always distinguishable from one that never happened.
     *
     * Without it, a pending row with no checkoutRequestId is ambiguous: the
     * push might never have been attempted, or it might have been accepted by
     * Safaricom while the process crashed before recording the id. Releasing
     * the second case would let a retry add a second live prompt and charge
     * the guest twice.
     */
    pushDispatchedAt: timestamp("push_dispatched_at", { withTimezone: true }),

    // M-Pesa STK push correlation IDs — needed to match async callbacks
    // back to this payment attempt.
    checkoutRequestId: text("checkout_request_id"),
    merchantRequestId: text("merchant_request_id"),
    mpesaReceiptNumber: text("mpesa_receipt_number"),
    resultCode: integer("result_code"),
    resultDesc: text("result_desc"),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  table => [
    unique("payments_host_id_id_key").on(table.hostId, table.id),
    foreignKey({
      name: "payments_booking_fk",
      columns: [table.hostId, table.bookingId],
      foreignColumns: [bookings.hostId, bookings.id],
    }).onDelete("cascade"),
    index("payments_booking_idx").on(table.bookingId),
    uniqueIndex("payments_checkout_request_idx").on(table.checkoutRequestId),
    wholeShillings("payments_amount_whole", table.amountCents),
    // At most one in-flight attempt per booking. A check-then-insert in the
    // handler cannot guarantee this — two concurrent requests both read "none
    // pending" and both push, putting two PIN prompts on the guest's handset
    // and letting them be charged twice. A partial unique index makes the
    // second insert fail outright.
    //
    // Stale attempts are moved to `timeout` before a new insert, so an
    // abandoned prompt can't block retries forever.
    uniqueIndex("payments_one_pending_per_booking")
      .on(table.bookingId)
      .where(sql`${table.status} = 'pending'`),
  ],
);

// ---------------------------------------------------------------------------
// Refunds — money returned to a guest.
//
// A record of what was sent back, not a mechanism for sending it: Safaricom's
// Reversal API is a separate product needing credentials this system does not
// hold. The money moves by hand; this is what stops the system losing track
// of what it owes.
// ---------------------------------------------------------------------------

export const refunds = pgTable(
  "refunds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    /** Why the money went back — refund reviews are read by humans. */
    reason: text("reason").notNull(),
    /**
     * The transaction that carried the money back. Required, because it is
     * the only thing separating a refund that happened from an intention to
     * make one — and a recorded refund clears the payment from the attention
     * list, so an unbacked record would hide money that was never returned.
     */
    mpesaReference: text("mpesa_reference").notNull(),
    /** The admin who recorded it, so the trail names a person. */
    issuedBy: text("issued_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
  },
  table => [
    // restrict, not cascade: deleting a payment must never silently erase
    // the record that money was returned for it.
    foreignKey({
      name: "refunds_payment_fk",
      columns: [table.hostId, table.paymentId],
      foreignColumns: [payments.hostId, payments.id],
    }).onDelete("restrict"),
    index("refunds_payment_idx").on(table.paymentId),
    check("refunds_amount_positive", sql`${table.amountCents} > 0`),
    check("refunds_amount_whole", sql`${table.amountCents} % 100 = 0`),
    // NOT NULL alone lets '' and '   ' through, which is the same hazard by
    // another door: a blank reference is not proof the money moved, yet it
    // would still clear the payment from the attention list. The Zod schema
    // trims and rejects blanks for a readable 422; this is the backstop for
    // anything that bypasses it — a seed script, a manual insert, a future
    // code path.
    check("refunds_reference_not_blank", sql`length(trim(${table.mpesaReference})) > 0`),
    // The rule that total refunds never exceed the payment spans rows, so no
    // CHECK can express it. Enforced in the handler under a lock on the
    // payment row — see recordRefund().
  ],
);

// ---------------------------------------------------------------------------
// Reviews — tied to a completed booking, not just a property, so only
// guests who actually stayed can review.
// ---------------------------------------------------------------------------

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: uuid("host_id").notNull(),
    bookingId: uuid("booking_id").notNull(),
    propertyId: uuid("property_id").notNull(),
    guestId: text("guest_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(),
    comment: text("comment"),
    createdAt: createdAt(),
  },
  table => [
    foreignKey({
      name: "reviews_booking_fk",
      columns: [table.hostId, table.bookingId],
      foreignColumns: [bookings.hostId, bookings.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "reviews_property_fk",
      columns: [table.hostId, table.propertyId],
      foreignColumns: [properties.hostId, properties.id],
    }).onDelete("cascade"),
    uniqueIndex("reviews_booking_idx").on(table.bookingId), // one review per booking
    index("reviews_property_idx").on(table.propertyId),
    check("reviews_rating_range", sql`${table.rating} BETWEEN 1 AND 5`),
  ],
);

/**
 * Every table that belongs to one host. `rls.test.ts` holds each to its policy,
 * and fails if a table with a `host_id` is missing from the list.
 */
export const TENANT_TABLES = [
  "host_addresses",
  "subscription_payments",
  "memberships",
  "amenities",
  "properties",
  "property_images",
  "property_blackouts",
  "property_rate_overrides",
  "property_amenities",
  "bookings",
  "payments",
  "refunds",
  "reviews",
] as const;

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

// ALL relations for `user` live here, including the auth-side ones (sessions,
// accounts) that the Better Auth CLI would otherwise emit into auth-schema.ts.
// Drizzle allows only one `relations()` config per table, and db/index.ts
// spreads both modules into a single schema object — so a second definition
// over there would silently clobber this one rather than erroring.
export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  memberships: many(memberships),
  bookings: many(bookings),
  reviews: many(reviews),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));

export const hostsRelations = relations(hosts, ({ many }) => ({
  memberships: many(memberships),
  properties: many(properties),
}));

export const membershipsRelations = relations(memberships, ({ one }) => ({
  host: one(hosts, { fields: [memberships.hostId], references: [hosts.id] }),
  user: one(user, { fields: [memberships.userId], references: [user.id] }),
}));

export const propertiesRelations = relations(properties, ({ one, many }) => ({
  host: one(hosts, { fields: [properties.hostId], references: [hosts.id] }),
  images: many(propertyImages),
  amenities: many(propertyAmenities),
  blackouts: many(propertyBlackouts),
  rateOverrides: many(propertyRateOverrides),
  bookings: many(bookings),
  reviews: many(reviews),
}));

export const propertyImagesRelations = relations(propertyImages, ({ one }) => ({
  property: one(properties, {
    fields: [propertyImages.propertyId],
    references: [properties.id],
  }),
}));

export const propertyBlackoutsRelations = relations(propertyBlackouts, ({ one }) => ({
  property: one(properties, {
    fields: [propertyBlackouts.propertyId],
    references: [properties.id],
  }),
}));

export const propertyRateOverridesRelations = relations(propertyRateOverrides, ({ one }) => ({
  property: one(properties, {
    fields: [propertyRateOverrides.propertyId],
    references: [properties.id],
  }),
}));

export const amenitiesRelations = relations(amenities, ({ many }) => ({
  properties: many(propertyAmenities),
}));

export const propertyAmenitiesRelations = relations(propertyAmenities, ({ one }) => ({
  property: one(properties, {
    fields: [propertyAmenities.propertyId],
    references: [properties.id],
  }),
  amenity: one(amenities, {
    fields: [propertyAmenities.amenityId],
    references: [amenities.id],
  }),
}));

export const bookingsRelations = relations(bookings, ({ one, many }) => ({
  property: one(properties, {
    fields: [bookings.propertyId],
    references: [properties.id],
  }),
  guest: one(user, { fields: [bookings.guestId], references: [user.id] }),
  payments: many(payments),
  review: one(reviews),
}));

export const paymentsRelations = relations(payments, ({ one, many }) => ({
  booking: one(bookings, {
    fields: [payments.bookingId],
    references: [bookings.id],
  }),
  refunds: many(refunds),
}));

export const refundsRelations = relations(refunds, ({ one }) => ({
  payment: one(payments, {
    fields: [refunds.paymentId],
    references: [payments.id],
  }),
  issuer: one(user, { fields: [refunds.issuedBy], references: [user.id] }),
}));

export const reviewsRelations = relations(reviews, ({ one }) => ({
  booking: one(bookings, {
    fields: [reviews.bookingId],
    references: [bookings.id],
  }),
  property: one(properties, {
    fields: [reviews.propertyId],
    references: [properties.id],
  }),
  guest: one(user, { fields: [reviews.guestId], references: [user.id] }),
}));
