import type { SQL } from "drizzle-orm";

import { and, eq, sql } from "drizzle-orm";
import { once } from "node:events";

import type { HostStatus, MembershipRole } from "@/db/schema";
import type { SettlementScope } from "@/lib/payment-settlement";
import type { CurrentHost, UserRole } from "@/lib/types";

import realApp from "@/app";
import db, { pool } from "@/db";
import { hosts, memberships, properties, user } from "@/db/schema";
import { asHost } from "@/db/tenant-transaction";
import { sentOtps } from "@/lib/auth";
import { generateCallbackToken } from "@/lib/crypto";
import { sentEmails } from "@/lib/email";
import { loadMpesaAccount, sealCredentials } from "@/lib/mpesa-account";
import { normalizeKenyanPhone } from "@/lib/phone";
import { redis } from "@/lib/redis";

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

export type TestHost = CurrentHost & { mpesaCallbackToken: string | null };

/**
 * The host a test acts for unless it says otherwise. `resetDb` fills it with a
 * new one before each test, so read it inside the test, never at the top of a
 * file.
 */
export const testHost = {} as TestHost;

let hostCounter = 0;

/** Keys that belong to nobody. Every call to Safaricom is mocked in tests. */
export const TEST_MPESA_KEYS = {
  consumerKey: "test-consumer-key",
  consumerSecret: "test-consumer-secret",
  passkey: "test-passkey",
};

/** Creates a host, by default an active one that takes M-Pesa. */
export async function makeHost(overrides: {
  name?: string;
  subdomain?: string;
  status?: HostStatus;
  phone?: string | null;
  email?: string | null;
  takesMpesa?: boolean;
} = {}): Promise<TestHost> {
  const { takesMpesa = true, ...given } = overrides;
  hostCounter += 1;

  const [row] = await db
    .insert(hosts)
    .values({
      name: `Test Host ${hostCounter}`,
      subdomain: `host${hostCounter}`,
      status: "active",
      ...given,
      ...(takesMpesa && {
        mpesaShortcode: "174379",
        mpesaCredentials: sealCredentials(TEST_MPESA_KEYS),
        mpesaCallbackToken: generateCallbackToken(),
      }),
    })
    .returning({
      id: hosts.id,
      name: hosts.name,
      subdomain: hosts.subdomain,
      status: hosts.status,
      phone: hosts.phone,
      email: hosts.email,
      mpesaCallbackToken: hosts.mpesaCallbackToken,
    });

  return row;
}

/** The headers that address a request to a host, as a visitor's browser would. */
export function at(host: Pick<CurrentHost, "subdomain">) {
  return { host: `${host.subdomain}.localhost` };
}

/** Gives somebody a role at a host. */
export async function addMembership(
  userId: string,
  hostId: string,
  role: MembershipRole = "admin",
  isActive = true,
) {
  const [row] = await db.insert(memberships).values({ userId, hostId, role, isActive }).returning();
  return row;
}

/** What the jobs and notifications take: a host, and a way to act as them. */
export function scopeOf(host: CurrentHost = testHost) {
  return { host, asHost: asHost(host.id) };
}

/** What settling a payment takes: the above and the host's M-Pesa account. */
export async function settlementScopeOf(host: CurrentHost = testHost): Promise<SettlementScope> {
  const scope = scopeOf(host);
  const account = await scope.asHost(tx => loadMpesaAccount(tx, host.id));

  if (!account)
    throw new Error(`${host.name} was made without M-Pesa`);

  return { ...scope, account };
}

/**
 * The app, reached at the test host's address unless a request names another.
 *
 * The address is how a host is chosen, so a request without one would test the
 * "no such host" answer instead of what the test meant.
 */
export const app = {
  request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("host") && testHost.subdomain)
      headers.set("host", at(testHost).host);

    return realApp.request(path, { ...init, headers });
  },
};

// ---------------------------------------------------------------------------
// State between tests
// ---------------------------------------------------------------------------

/**
 * Clears rate-limit counters so each test starts with a full budget.
 *
 * Every test request arrives with no IP, so they all share one key — without
 * this, later tests in a file would be throttled by earlier ones and fail for
 * reasons unrelated to what they assert.
 */
export async function resetRateLimits() {
  // The client refuses commands until it is connected, and on a busy machine the
  // first test gets here sooner than that.
  if (redis.status !== "ready")
    await once(redis, "ready", { signal: AbortSignal.timeout(5000) });

  const keys = await redis.keys("rl:*");
  if (keys.length > 0)
    await redis.del(...keys);
}

/**
 * Wipes every table between tests and makes a new `testHost`. The tables are
 * discovered, so a new one doesn't silently start leaking state across tests.
 */
export async function resetDb() {
  await resetRateLimits();

  // Captured mail is per-test state like anything else. Left uncleared, a
  // later test sees a previous one's messages and asserts against them.
  sentEmails.length = 0;

  const { rows } = await pool.query<{ tablename: string }>(`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '__drizzle_migrations'
  `);

  const tables = rows.map(r => `"${r.tablename}"`).join(", ");
  await pool.query(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);

  Object.assign(testHost, await makeHost());
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

async function postJson(path: string, body: unknown, cookie?: string) {
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

export interface TestUser {
  id: string;
  phoneNumber: string;
  /** Ready-to-spread request headers carrying the session cookie. */
  headers: { cookie: string };
}

/**
 * Signs a user in through the real phone+OTP flow rather than forging a
 * session row — that way the tests exercise the same code path production
 * does, and cookie signing can't silently drift out of sync.
 *
 * "admin" means somebody who runs `testHost`; anyone else is a guest there.
 * Roles are written straight to the database because no client may set one.
 */
export async function signIn(
  phoneNumber: string,
  role: UserRole | MembershipRole = "user",
): Promise<TestUser> {
  const normalized = normalizeKenyanPhone(phoneNumber);
  if (!normalized)
    throw new Error(`Test used an invalid Kenyan number: ${phoneNumber}`);

  const sent = await postJson("/api/auth/phone-number/send-otp", {
    phoneNumber: normalized,
  });
  if (!sent.ok)
    throw new Error(`send-otp failed: ${sent.status} ${await sent.text()}`);

  const code = sentOtps.get(normalized);
  if (!code)
    throw new Error(`No OTP captured for ${normalized}`);

  const verified = await postJson("/api/auth/phone-number/verify", {
    phoneNumber: normalized,
    code,
  });
  if (!verified.ok)
    throw new Error(`verify failed: ${verified.status} ${await verified.text()}`);

  const setCookie = verified.headers.get("set-cookie");
  if (!setCookie)
    throw new Error("verify returned no session cookie");

  // Keep only the name=value pairs; a request Cookie header carries no attributes.
  const cookie = setCookie
    .split(/,(?=\s*[^;=\s]+=)/)
    .map(c => c.split(";")[0].trim())
    .join("; ");

  const [row] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.phoneNumber, normalized));

  if (!row)
    throw new Error(`User row missing after verify for ${normalized}`);

  if (role === "superadmin")
    await db.update(user).set({ role }).where(eq(user.id, row.id));
  if (role === "admin")
    await addMembership(row.id, testHost.id);

  return { id: row.id, phoneNumber: normalized, headers: { cookie } };
}

let phoneCounter = 0;

/** Unique valid Kenyan mobile number, so tests never collide on the unique index. */
export function nextPhone() {
  phoneCounter += 1;
  return `+2547${String(10_000_000 + phoneCounter).slice(0, 8)}`;
}

type PropertyOverrides = Partial<typeof properties.$inferInsert>;

/** Creates an active, bookable property of `testHost`, or of `hostId`. */
export async function makeProperty(overrides: PropertyOverrides = {}) {
  const [row] = await db
    .insert(properties)
    .values({
      hostId: testHost.id,
      title: "Diani Beach Villa",
      description: "Three-bedroom villa a short walk from the beach.",
      propertyType: "villa",
      status: "active",
      county: "Kwale",
      town: "Diani",
      maxGuests: 6,
      bedrooms: 3,
      bathrooms: 2,
      beds: 4,
      // KES 8,500/night, in cents and divisible by 100 as the CHECK requires.
      pricePerNightCents: 850_000,
      cleaningFeeCents: 150_000,
      ...overrides,
    })
    .returning();

  return row;
}

/** The Postgres backend behind a transaction, so lock tests can name their holder. */
export async function backendPid(
  tx: { execute: (query: SQL) => Promise<{ rows: Record<string, unknown>[] }> },
): Promise<number> {
  const { rows } = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
  return Number(rows[0].pid);
}

/**
 * Waits until Postgres reports a backend blocked on a lock, or `waiters` of
 * them: a second one queues behind the first, and counts as well.
 *
 * A fixed sleep only guesses that contention happened and passes whenever the
 * timer is generous; this asks the database directly. The window sits under
 * vitest's default test timeout so a missing lock fails as an assertion
 * rather than an opaque "test timed out".
 */
export async function waitForBlockedBackend(
  holderPid: number,
  waiters = 1,
): Promise<boolean> {
  const deadline = Date.now() + 2500;

  while (Date.now() < deadline) {
    // Only waiters blocked by *this* holder count. Any active backend waiting
    // on any lock would otherwise satisfy the check — a dev server, a studio
    // session, a leftover connection — and the test would pass without the
    // contention it claims to observe.
    const { rows } = await pool.query<{ n: number }>(
      `WITH RECURSIVE blocked AS (
         SELECT $1::int AS pid
         UNION
         SELECT waiting.pid FROM pg_stat_activity waiting
         JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(waiting.pid))
         WHERE waiting.wait_event_type = 'Lock' AND waiting.state = 'active'
       )
       SELECT count(*)::int - 1 AS n FROM blocked`,
      [holderPid],
    );
    if (rows[0].n >= waiters)
      return true;

    await new Promise(resolve => setTimeout(resolve, 20));
  }

  return false;
}

/** `offset` days from today as a YYYY-MM-DD string, matching the `date` columns. */
export function dayFromNow(offset: number) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

/**
 * Signs up and signs in with email+password — the method that works while SMS
 * is deferred, and the one most guests will actually use today.
 */
export async function signUpWithEmail(
  email: string,
  password = "correct-horse-battery",
  name = "Test Guest",
): Promise<TestUser> {
  const res = await postJson("/api/auth/sign-up/email", { email, password, name });
  if (!res.ok)
    throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);

  const setCookie = res.headers.get("set-cookie");
  if (!setCookie)
    throw new Error("sign-up returned no session cookie");

  const cookie = setCookie
    .split(/,(?=\s*[^;=\s]+=)/)
    .map(c => c.split(";")[0].trim())
    .join("; ");

  const [row] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
  if (!row)
    throw new Error(`User row missing after sign-up for ${email}`);

  return { id: row.id, phoneNumber: "", headers: { cookie } };
}

let emailCounter = 0;

/** Unique address, so tests never collide on user.email's unique index. */
export function nextEmail() {
  emailCounter += 1;
  return `guest${emailCounter}@example.test`;
}

/**
 * Takes somebody's access away while they are asking for something: `ask` has
 * passed the check on who may do it, and is waiting, when the removal is saved.
 */
export async function whileLosingAccess(
  person: Pick<TestUser, "id">,
  ask: () => Response | Promise<Response>,
  host: Pick<CurrentHost, "id"> = testHost,
): Promise<Response> {
  let asking: Promise<Response> | undefined;

  await db.transaction(async (tx) => {
    // What removing somebody does (routes/staff).
    await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, host.id)).for("update");
    await tx.update(memberships)
      .set({ isActive: false })
      .where(and(eq(memberships.userId, person.id), eq(memberships.hostId, host.id)));

    const holder = await backendPid(tx);
    asking = Promise.resolve(ask());

    if (!await waitForBlockedBackend(holder))
      throw new Error("The request did not wait for the removal");
  });

  return asking!;
}
