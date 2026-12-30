import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { memberships } from "@/db/schema";
import { addMembership, app, at, makeHost, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail, testHost } from "@/test/helpers";

function send(method: string, path: string, headers: object, body: unknown) {
  return app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("staff routes", () => {
  let admin: TestUser;

  beforeEach(async () => {
    await resetDb();
    admin = await signIn(nextPhone(), "admin");
  });

  const everyone = async (headers: object = admin.headers) =>
    (await (await app.request("/staff", { headers: { ...headers } })).json()).data as { id: string; email: string; isActive: boolean }[];

  it("lists who runs this host, and not who runs another", async () => {
    const other = await makeHost();
    const stranger = await signIn(nextPhone());
    await addMembership(stranger.id, other.id);

    expect(await everyone()).toHaveLength(1);
  });

  it("gives access to somebody with an account, whatever the capitals", async () => {
    const email = nextEmail();
    const person = await signUpWithEmail(email);

    const res = await send("POST", "/staff", admin.headers, { email: email.toUpperCase() });

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ email, role: "admin", isActive: true });
    expect((await app.request("/staff", { headers: person.headers })).status).toBe(200);
  });

  it("explains when nobody has signed up with the address", async () => {
    const res = await send("POST", "/staff", admin.headers, { email: "nobody@example.test" });

    expect(res.status).toBe(422);
    expect((await res.json()).error.issues[0]).toMatchObject({ path: ["email"] });
  });

  it("gives no access at any other host", async () => {
    const other = await makeHost();
    const email = nextEmail();
    const person = await signUpWithEmail(email);
    await send("POST", "/staff", admin.headers, { email });

    expect((await app.request("/staff", { headers: { ...person.headers, ...at(other) } })).status).toBe(403);
  });

  it("takes access away, and adding them again gives it back", async () => {
    const email = nextEmail();
    const person = await signUpWithEmail(email);
    const { id } = await (await send("POST", "/staff", admin.headers, { email })).json();

    expect((await send("PATCH", `/staff/${id}`, admin.headers, { isActive: false })).status).toBe(200);
    expect((await app.request("/staff", { headers: person.headers })).status).toBe(403);

    expect((await send("POST", "/staff", admin.headers, { email })).status).toBe(201);
    expect((await app.request("/staff", { headers: person.headers })).status).toBe(200);
    expect(await everyone()).toHaveLength(2);
  });

  it("keeps the last person with access", async () => {
    const [me] = await everyone();

    const res = await send("PATCH", `/staff/${me.id}`, admin.headers, { isActive: false });

    expect(res.status).toBe(409);
    expect((await everyone())[0].isActive).toBe(true);
  });

  it("lets only one win when two admins remove each other at once", async () => {
    const second = await signIn(nextPhone(), "admin");
    const rows = await db.select().from(memberships).where(eq(memberships.hostId, testHost.id));
    const mine = rows.find(r => r.userId === admin.id)!;
    const theirs = rows.find(r => r.userId === second.id)!;

    const answers = await Promise.all([
      send("PATCH", `/staff/${theirs.id}`, admin.headers, { isActive: false }),
      send("PATCH", `/staff/${mine.id}`, second.headers, { isActive: false }),
    ]);

    // The loser is refused either as the last admin, or because they had
    // already lost their own access by the time they were checked.
    const statuses = answers.map(r => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);

    const active = (await db.select().from(memberships)).filter(r => r.isActive);
    expect(active).toHaveLength(1);
  });

  it("404s a person at another host", async () => {
    const other = await makeHost();
    const stranger = await signIn(nextPhone());
    const theirs = await addMembership(stranger.id, other.id);

    const res = await send("PATCH", `/staff/${theirs.id}`, admin.headers, { isActive: false });

    expect(res.status).toBe(404);
    const [row] = await db.select().from(memberships).where(eq(memberships.id, theirs.id));
    expect(row.isActive).toBe(true);
  });
});
