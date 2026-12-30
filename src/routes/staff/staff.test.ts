import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { hosts, memberships } from "@/db/schema";
import { addMembership, app, at, backendPid, makeHost, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail, testHost, waitForBlockedBackend } from "@/test/helpers";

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

    // The loser had already lost their own access when their turn came.
    expect(answers.map(r => r.status).sort()).toEqual([200, 403]);

    const active = (await db.select().from(memberships)).filter(r => r.isActive);
    expect(active).toHaveLength(1);
  });

  /*
   * Their request has passed the check on who may do this, and is waiting when
   * the removal is saved. Each of these would outlast the removal.
   */
  describe("somebody whose access is taken away while they are asking", () => {
    async function whileBeingRemoved(ask: (them: { id: string; email: string; headers: object }) => Promise<Response>) {
      const email = nextEmail();
      const { headers } = await signUpWithEmail(email);
      const { id } = await (await send("POST", "/staff", admin.headers, { email })).json();

      let asking: Promise<Response> | undefined;

      await db.transaction(async (tx) => {
        await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, testHost.id)).for("update");
        await tx.update(memberships).set({ isActive: false }).where(eq(memberships.id, id));

        const holder = await backendPid(tx);
        asking = ask({ id, email, headers });
        expect(await waitForBlockedBackend(holder)).toBe(true);
      });

      return { id, status: (await asking!).status };
    }

    it.each<[string, Parameters<typeof whileBeingRemoved>[0]]>([
      ["add themselves again", async them => send("POST", "/staff", them.headers, { email: them.email })],
      ["give themselves access back", async them => send("PATCH", `/staff/${them.id}`, them.headers, { isActive: true })],
    ])("cannot %s", async (_what, ask) => {
      const { id, status } = await whileBeingRemoved(ask);

      expect(status).toBe(403);
      expect((await everyone()).find(p => p.id === id)!.isActive).toBe(false);
    });

    it("cannot let somebody else in", async () => {
      const email = nextEmail();
      await signUpWithEmail(email);

      const { status } = await whileBeingRemoved(async them => send("POST", "/staff", them.headers, { email }));

      expect(status).toBe(403);
      expect((await everyone()).map(p => p.email)).not.toContain(email);
    });

    it("cannot take away anybody else's access", async () => {
      const third = await signIn(nextPhone());
      const { id: thirdId } = await addMembership(third.id, testHost.id);

      const { status } = await whileBeingRemoved(async them => send("PATCH", `/staff/${thirdId}`, them.headers, { isActive: false }));

      expect(status).toBe(403);
      expect((await everyone()).find(p => p.id === thirdId)!.isActive).toBe(true);
    });
  });

  it("lets somebody with access give it back to another", async () => {
    const email = nextEmail();
    const person = await signUpWithEmail(email);
    const { id } = await (await send("POST", "/staff", admin.headers, { email })).json();
    await send("PATCH", `/staff/${id}`, admin.headers, { isActive: false });

    expect((await send("PATCH", `/staff/${id}`, admin.headers, { isActive: true })).status).toBe(200);
    expect((await app.request("/staff", { headers: person.headers })).status).toBe(200);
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
