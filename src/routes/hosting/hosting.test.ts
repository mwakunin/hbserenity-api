import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { hosts, memberships } from "@/db/schema";
import { STARTING_AMENITIES } from "@/lib/amenities";
import { addDays, todayInBusinessZone } from "@/lib/dates";
import { addMembership, app, at, makeHost, nextEmail, resetDb, signUpWithEmail, testHost } from "@/test/helpers";

/** The product's own address, where nobody is a host yet. */
const ROOT = { host: "localhost:9999" };

describe("opening a site of one's own", () => {
  let person: TestUser;

  beforeEach(async () => {
    await resetDb();
    person = await signUpWithEmail(nextEmail());
  });

  function open(body: object, who: Pick<TestUser, "headers"> | null = person) {
    return app.request("/hosts", {
      method: "POST",
      headers: { "content-type": "application/json", ...ROOT, ...who?.headers },
      body: JSON.stringify(body),
    });
  }

  it("says what a host pays, to anybody", async () => {
    const res = await app.request("/offer", { headers: ROOT });

    expect(await res.json()).toEqual({ monthlyPriceCents: 150_000, trialDays: 30 });
  });

  it("puts the site up at once, with its owner in charge of it", async () => {
    const res = await open({ name: " Diani Villas ", subdomain: "Diani" });

    expect(res.status).toBe(201);
    const site = await res.json();
    expect(site).toMatchObject({ name: "Diani Villas", subdomain: "diani" });

    const mine = { ...person.headers, ...at(site) };
    expect((await (await app.request("/host", { headers: at(site) })).json()).name).toBe("Diani Villas");
    expect(await (await app.request("/host/membership", { headers: mine })).json()).toEqual({ roles: ["admin"] });
    expect((await (await app.request("/amenities", { headers: mine })).json()).data)
      .toHaveLength(STARTING_AMENITIES.length);
  });

  it("starts with the free days", async () => {
    const { id } = await (await open({ name: "Diani Villas", subdomain: "diani" })).json();

    const [host] = await db.select().from(hosts).where(eq(hosts.id, id));
    expect(host).toMatchObject({ status: "trial", paidUntil: addDays(todayInBusinessZone(), 30) });
  });

  it("gives its owner nothing at anybody else's", async () => {
    await open({ name: "Diani Villas", subdomain: "diani" });

    expect((await app.request("/staff", { headers: person.headers })).status).toBe(403);
  });

  it("takes no more from the form than the name and the address", async () => {
    const { id } = await (await open({
      name: "Diani Villas",
      subdomain: "diani",
      status: "active",
      paidUntil: null,
    })).json();

    const [host] = await db.select().from(hosts).where(eq(hosts.id, id));
    expect(host.status).toBe("trial");
    expect(host.paidUntil).not.toBeNull();
  });

  it("asks for an account first", async () => {
    expect((await open({ name: "Diani Villas", subdomain: "diani" }, null)).status).toBe(401);
  });

  it("refuses an address somebody has", async () => {
    expect((await open({ name: "Another", subdomain: testHost.subdomain })).status).toBe(409);
  });

  it("refuses an address somebody used to have", async () => {
    const old = testHost.subdomain;
    await db.update(hosts).set({ subdomain: "moved-away" }).where(eq(hosts.id, testHost.id));

    expect((await open({ name: "Another", subdomain: old })).status).toBe(409);
  });

  it.each(["mpesa", "support", "brixa", "login"])("refuses %s, which guests would take for us", async (subdomain) => {
    expect((await open({ name: "Not us", subdomain })).status).toBe(422);
  });

  it("stops at three, even when asked for two at once", async () => {
    await open({ name: "One", subdomain: "one-site" });
    await open({ name: "Two", subdomain: "two-site" });

    const last = await Promise.all([
      open({ name: "Three", subdomain: "three-site" }),
      open({ name: "Four", subdomain: "four-site" }),
    ]);

    expect(last.map(res => res.status).sort()).toEqual([201, 409]);
  });

  it("counts the sites somebody opened, not those they were let into", async () => {
    for (let i = 0; i < 3; i += 1)
      await addMembership(person.id, (await makeHost()).id);

    expect((await open({ name: "My first", subdomain: "my-first" })).status).toBe(201);
  });

  it("still counts one they no longer run", async () => {
    for (const subdomain of ["one-site", "two-site", "three-site"])
      await open({ name: "Mine", subdomain });
    await db.update(memberships).set({ isActive: false }).where(eq(memberships.userId, person.id));

    expect((await open({ name: "Four", subdomain: "four-site" })).status).toBe(409);
  });

  it("lists the sites somebody runs, and only those they still do", async () => {
    await open({ name: "Diani Villas", subdomain: "diani" });
    await addMembership(person.id, testHost.id, "admin", false);
    await makeHost({ name: "Somebody else's" });

    const { data } = await (await app.request("/hosts", { headers: { ...ROOT, ...person.headers } })).json();

    expect(data).toEqual([{ name: "Diani Villas", subdomain: "diani", status: "trial" }]);
  });
});
