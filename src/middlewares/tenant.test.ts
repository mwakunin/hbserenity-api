import { eq } from "drizzle-orm";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import type { AppOpenAPI } from "@/lib/types";

import db, { appPool } from "@/db";
import { amenities, hosts } from "@/db/schema";
import { createHostRouter, createTenantRouter, createTestApp } from "@/lib/create-app";
import { addMembership, app, at, makeHost, makeProperty, nextPhone, resetDb, resetRateLimits, signIn, testHost } from "@/test/helpers";

import { withHost, withTenant } from "./tenant";

const ROUTES = path.resolve(import.meta.dirname, "../routes");

interface AnyRoute {
  path: string;
  method: string;
  middleware?: unknown[];
}

/** Every route declared in a `*.routes.ts` file. */
async function everyRoute(): Promise<AnyRoute[]> {
  const found: AnyRoute[] = [];

  for (const entry of await readdir(ROUTES, { withFileTypes: true })) {
    if (!entry.isDirectory())
      continue;

    const exported = await import(path.join(ROUTES, entry.name, `${entry.name}.routes.ts`));
    for (const value of Object.values(exported) as Partial<AnyRoute>[]) {
      if (typeof value?.path === "string" && typeof value.method === "string")
        found.push(value as AnyRoute);
    }
  }

  return found;
}

const named = (route: AnyRoute) => `${route.method.toUpperCase()} ${route.path}`;

describe("which host a request is for", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("answers for the host at the address", async () => {
    const other = await makeHost({ name: "Diani Villas" });

    const mine = await (await app.request("/host")).json();
    const theirs = await (await app.request("/host", { headers: at(other) })).json();

    expect(mine.name).toBe(testHost.name);
    expect(theirs.name).toBe("Diani Villas");
  });

  it.each([
    ["a name nobody has", "nobody.localhost"],
    ["the root domain", "localhost"],
    ["another domain", "host.example.test"],
    ["a reserved name", "api.localhost"],
  ])("404s %s", async (_case, host) => {
    const res = await app.request("/properties", { headers: { host } });

    expect(res.status).toBe(404);
    expect((await res.json()).message).toBe("No host found for this address");
  });

  describe("when the web app asks on a visitor's behalf", () => {
    // It calls the API at an internal address, so `Host` says nothing.
    const onBehalfOf = (site: string, headers = {}) =>
      app.request("/host", { headers: { "host": "api.internal:9999", "x-site-host": site, ...headers } });

    it("answers for the site it names", async () => {
      const other = await makeHost({ name: "Diani Villas" });
      const res = await onBehalfOf(`${other.subdomain}.localhost:3000`);

      expect(res.status).toBe(200);
      expect((await res.json()).name).toBe("Diani Villas");
      expect(res.headers.get("vary")).toContain("X-Site-Host");
    });

    // Falling back to `Host` would show one host's homes at a wrong address.
    it.each(["", "localhost", "nobody.localhost", "a.localhost, b.localhost"])(
      "404s when it names no host (%j), whatever Host says",
      async (site) => {
        expect((await onBehalfOf(site, at(testHost))).status).toBe(404);
      },
    );

    it("gives staff nothing at a host they do not work for", async () => {
      const admin = await signIn(nextPhone(), "admin");
      const other = await makeHost();
      const askAt = (site: string) =>
        app.request("/staff", { headers: { ...admin.headers, "x-site-host": site } });

      expect((await askAt(`${testHost.subdomain}.localhost`)).status).toBe(200);
      expect((await askAt(`${other.subdomain}.localhost`)).status).toBe(403);
    });
  });

  it("closes a suspended host's site to guests and staff", async () => {
    const admin = await signIn(nextPhone(), "admin");
    await db.update(hosts).set({ status: "suspended" }).where(eq(hosts.id, testHost.id));

    expect((await app.request("/properties")).status).toBe(403);
    expect((await app.request("/staff", { headers: admin.headers })).status).toBe(403);
  });

  it("opens the site of a host on trial", async () => {
    const trial = await makeHost({ status: "trial" });

    expect((await app.request("/properties", { headers: at(trial) })).status).toBe(200);
  });

  // The guard for the next route somebody adds. Without one of the two, a
  // handler has no `c.var.db`, and reaching for `db` would see every host.
  it("is asked by every route except the few that belong to no host", async () => {
    const routes = await everyRoute();
    const unscoped = routes
      .filter(r => !r.middleware?.some(m => m === withTenant || m === withHost))
      .map(named)
      .sort();

    expect(routes.length).toBeGreaterThan(35);
    expect(unscoped).toEqual([
      "GET /hosts",
      "GET /offer",
      "GET /superadmin/hosts",
      "PATCH /superadmin/hosts/{id}/address",
      "PATCH /superadmin/hosts/{id}/paid-until",
      "PATCH /superadmin/hosts/{id}/status",
      "POST /hosts",
      "POST /mpesa/callback/plan/{token}",
      "POST /mpesa/callback/{token}",
      "POST /superadmin/hosts",
      "POST /superadmin/hosts/{id}/staff",
    ]);
  });
});

describe("who runs a host", () => {
  beforeEach(async () => {
    await resetDb();
  });

  /** What anybody, or any signed-in guest, may do at a host's site. */
  const OPEN_TO_GUESTS = [
    "GET /amenities",
    "GET /bookings",
    "GET /bookings/{id}",
    "GET /bookings/{id}/payments",
    "GET /host",
    "GET /host/membership",
    "GET /hosts",
    "GET /offer",
    "GET /properties",
    "GET /properties/{id}",
    "GET /properties/{id}/availability",
    "GET /properties/{id}/quote",
    "GET /properties/{id}/reviews",
    "POST /bookings",
    "POST /bookings/{id}/cancel",
    "POST /bookings/{id}/pay",
    "POST /bookings/{id}/review",
    "POST /hosts",
    "POST /mpesa/callback/plan/{token}",
    "POST /mpesa/callback/{token}",
  ];

  // Asked of the running app rather than read from the route files: what
  // matters is the answer. A route added without its guard turns up here.
  it("refuses another host's admin on every route a guest may not use", async () => {
    const other = await makeHost();
    const stranger = await signIn(nextPhone());
    await addMembership(stranger.id, other.id);

    const allowed: string[] = [];

    for (const route of await everyRoute()) {
      await resetRateLimits();
      const url = route.path.replace(/\{\w+\}/g, "4651e634-a530-4484-9b09-9616a28f35e3");
      const res = await app.request(url, {
        method: route.method.toUpperCase(),
        headers: { "content-type": "application/json", ...stranger.headers },
        ...(route.method !== "get" && { body: "{}" }),
      });

      if (res.status !== 403)
        allowed.push(named(route));
    }

    expect(allowed.sort()).toEqual(OPEN_TO_GUESTS);
  });

  it("tells somebody signed out apart from somebody without the right", async () => {
    const guest = await signIn(nextPhone());

    expect((await app.request("/staff")).status).toBe(401);
    expect((await app.request("/staff", { headers: guest.headers })).status).toBe(403);
  });

  it("forgets a role that has been taken away", async () => {
    const former = await signIn(nextPhone());
    await addMembership(former.id, testHost.id, "admin", false);

    expect((await app.request("/staff", { headers: former.headers })).status).toBe(403);
  });

  it("gives the operator no way into a host's business", async () => {
    const operator = await signIn(nextPhone(), "superadmin");

    expect((await app.request("/staff", { headers: operator.headers })).status).toBe(403);
  });

  it("lets one person run two hosts", async () => {
    const other = await makeHost();
    const both = await signIn(nextPhone(), "admin");
    await addMembership(both.id, other.id);

    expect((await app.request("/staff", { headers: both.headers })).status).toBe(200);
    expect((await app.request("/staff", { headers: { ...both.headers, ...at(other) } })).status).toBe(200);
  });
});

describe("the request's transaction", () => {
  beforeEach(async () => {
    await resetDb();
  });

  /** One route that adds an amenity, asks for later work, and answers `status`. */
  function appAnswering(status: 200 | 409, later: (committed: number) => void) {
    const router = createTenantRouter();
    router.post("/probe", withTenant, async (c) => {
      const { db: tx, host, afterCommit } = c.var;
      await tx.insert(amenities).values({ hostId: host.id, name: "Probe" });

      afterCommit(async (asHost) => {
        // The owner connection sees only what was committed.
        later((await db.select().from(amenities)).length);
        // And this one only this host's, which it could not see as nobody.
        expect(await asHost(t => t.select().from(amenities)))
          .toMatchObject([{ hostId: host.id, name: "Probe" }]);
      });

      return c.json({ ok: status === 200 }, status);
    });
    return createTestApp(router as unknown as AppOpenAPI);
  }

  it("commits first and then does the later work", async () => {
    const seen: number[] = [];
    const res = await appAnswering(200, n => seen.push(n))
      .request("/probe", { method: "POST", headers: at(testHost) });

    expect(res.status).toBe(200);
    expect(seen).toEqual([1]);
  });

  it("undoes the write, and skips the later work, when the answer is an error", async () => {
    const seen: number[] = [];
    const res = await appAnswering(409, n => seen.push(n))
      .request("/probe", { method: "POST", headers: at(testHost) });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false });
    expect(seen).toEqual([]);
    expect(await db.select().from(amenities)).toEqual([]);
  });

  it("keeps each finished step when a route works in steps", async () => {
    const router = createHostRouter();
    router.post("/probe", withHost, async (c) => {
      const { asHost, host } = c.var;
      await asHost(tx => tx.insert(amenities).values({ hostId: host.id, name: "First step" }));
      await asHost(async (tx) => {
        await tx.insert(amenities).values({ hostId: host.id, name: "Second step" });
        throw new Error("the second step failed");
      }).catch(() => {});
      return c.json({}, 502);
    });

    await createTestApp(router as unknown as AppOpenAPI)
      .request("/probe", { method: "POST", headers: at(testHost) });

    expect((await db.select().from(amenities)).map(a => a.name)).toEqual(["First step"]);
  });

  // Middleware registered on a router mounted at "/" runs for every router
  // after it, each time on another connection. These are attached per route.
  it("holds one connection per request", async () => {
    await makeProperty();
    const admin = await signIn(nextPhone(), "admin");

    for (const url of ["/host", "/properties", "/staff", "/blackouts"]) {
      let peak = 0;
      const timer = setInterval(() => {
        peak = Math.max(peak, appPool.totalCount - appPool.idleCount);
      }, 1);
      const res = await app.request(url, { headers: admin.headers });
      clearInterval(timer);

      expect(res.status).toBe(200);
      expect(peak, `${url} held ${peak} connections`).toBeLessThanOrEqual(1);
    }
  });
});
