import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import { STARTING_AMENITIES } from "@/lib/amenities";
import { addDays, todayInBusinessZone } from "@/lib/dates";
import { app, at, makeHost, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail, testHost } from "@/test/helpers";

const UNKNOWN_ID = "4651e634-a530-4484-9b09-9616a28f35e3";

describe("operator routes", () => {
  let operator: TestUser;

  beforeEach(async () => {
    await resetDb();
    operator = await signIn(nextPhone(), "superadmin");
  });

  function send(method: string, path: string, body?: unknown, headers: object = operator.headers) {
    return app.request(path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  it.each([
    ["GET", "/superadmin/hosts"],
    ["POST", "/superadmin/hosts"],
    ["PATCH", `/superadmin/hosts/${UNKNOWN_ID}/status`],
    ["PATCH", `/superadmin/hosts/${UNKNOWN_ID}/address`],
    ["PATCH", `/superadmin/hosts/${UNKNOWN_ID}/paid-until`],
    ["POST", `/superadmin/hosts/${UNKNOWN_ID}/staff`],
  ])("keeps %s %s from everybody else", async (method, path) => {
    const admin = await signIn(nextPhone(), "admin");
    const body = method === "GET" ? undefined : {};

    expect((await send(method, path, body, {})).status).toBe(401);
    expect((await send(method, path, body, admin.headers)).status).toBe(403);
  });

  it("lists every host without their M-Pesa secrets", async () => {
    await makeHost({ name: "Aberdare Cabins", takesMpesa: false });

    const res = await send("GET", "/superadmin/hosts");
    const body = await res.text();
    const { data } = JSON.parse(body);

    expect(data.map((h: { name: string }) => h.name)).toEqual(["Aberdare Cabins", testHost.name]);
    expect(data.map((h: { takesMpesa: boolean }) => h.takesMpesa)).toEqual([false, true]);
    expect(body).not.toMatch(/credentials|callbackToken/i);
    expect(body).not.toContain(testHost.mpesaCallbackToken!);
  });

  describe("adding a host", () => {
    it("opens their site at once, ready to add a home to", async () => {
      const res = await send("POST", "/superadmin/hosts", { name: "Serenity", subdomain: "Serenity" });

      expect(res.status).toBe(201);
      const host = await res.json();
      expect(host).toMatchObject({ name: "Serenity", subdomain: "serenity", status: "trial", takesMpesa: false });

      const profile = await app.request("/host", { headers: at(host) });
      expect((await profile.json()).name).toBe("Serenity");

      const { data } = await (await app.request("/amenities", { headers: at(host) })).json();
      expect(data).toHaveLength(STARTING_AMENITIES.length);
    });

    it("409s an address that is taken", async () => {
      const res = await send("POST", "/superadmin/hosts", { name: "Another", subdomain: testHost.subdomain });

      expect(res.status).toBe(409);
    });

    it.each(["api", "www", "a", "-bad", "bad-", "two words", "dots.inside", "under_score", "x".repeat(64)])(
      "rejects the address %s",
      async (subdomain) => {
        expect((await send("POST", "/superadmin/hosts", { name: "Wrong", subdomain })).status).toBe(422);
      },
    );
  });

  it("suspends a host and brings them back", async () => {
    await send("PATCH", `/superadmin/hosts/${testHost.id}/status`, { status: "suspended" });
    expect((await app.request("/properties")).status).toBe(403);

    await send("PATCH", `/superadmin/hosts/${testHost.id}/status`, { status: "active" });
    expect((await app.request("/properties")).status).toBe(200);
  });

  it("moves a host to another address", async () => {
    const old = testHost.subdomain;
    const res = await send("PATCH", `/superadmin/hosts/${testHost.id}/address`, { subdomain: "moved" });

    expect(res.status).toBe(200);
    expect((await res.json()).subdomain).toBe("moved");
    expect((await app.request("/properties", { headers: at({ subdomain: "moved" }) })).status).toBe(200);
    expect((await app.request("/properties", { headers: at({ subdomain: old }) })).status).toBe(410);
  });

  it("does not move a host to an address another one had", async () => {
    const other = await makeHost({ subdomain: "theirs" });
    await send("PATCH", `/superadmin/hosts/${other.id}/address`, { subdomain: "theirs-now" });

    const res = await send("PATCH", `/superadmin/hosts/${testHost.id}/address`, { subdomain: "theirs" });
    expect(res.status).toBe(409);
  });

  it("sets what a host has paid until, and makes one free", async () => {
    const path = `/superadmin/hosts/${testHost.id}/paid-until`;

    const dated = await send("PATCH", path, { paidUntil: "2020-01-31" });
    expect((await dated.json()).paidUntil).toBe("2020-01-31");
    expect((await (await app.request("/host")).json()).takesBookings).toBe(false);

    const free = await send("PATCH", path, { paidUntil: null });
    expect((await free.json()).paidUntil).toBeNull();
    expect((await (await app.request("/host")).json()).takesBookings).toBe(true);

    expect((await send("PATCH", path, { paidUntil: "31/01/2027" })).status).toBe(422);
  });

  it("gives a host it adds free days only when they are on trial", async () => {
    const add = async (subdomain: string, status: string) =>
      (await send("POST", "/superadmin/hosts", { name: "New", subdomain, status })).json();

    expect((await add("on-trial", "trial")).paidUntil).toBe(addDays(todayInBusinessZone(), 30));
    expect((await add("not-charged", "active")).paidUntil).toBeNull();
  });

  it("gives a new host their first admin, who can then add others", async () => {
    const host = await (await send("POST", "/superadmin/hosts", { name: "Serenity", subdomain: "serenity" })).json();
    const email = nextEmail();
    const first = await signUpWithEmail(email);
    const second = nextEmail();
    await signUpWithEmail(second);

    expect((await send("POST", `/superadmin/hosts/${host.id}/staff`, { email })).status).toBe(201);

    const added = await send("POST", "/staff", { email: second }, { ...first.headers, ...at(host) });
    expect(added.status).toBe(201);
  });

  it.each([
    ["a status", "PATCH", "status", { status: "active" }],
    ["an address", "PATCH", "address", { subdomain: "somewhere" }],
    ["a date", "PATCH", "paid-until", { paidUntil: null }],
    ["access", "POST", "staff", { email: "somebody@example.test" }],
  ])("404s %s for a host that does not exist", async (_case, method, action, body) => {
    expect((await send(method, `/superadmin/hosts/${UNKNOWN_ID}/${action}`, body)).status).toBe(404);
  });

  it("explains when the first admin has no account yet", async () => {
    const res = await send("POST", `/superadmin/hosts/${testHost.id}/staff`, { email: "nobody@example.test" });

    expect(res.status).toBe(422);
  });
});
