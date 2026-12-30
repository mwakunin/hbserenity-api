import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { hosts, memberships } from "@/db/schema";
import { MAX_ADDRESSES_PER_HOST } from "@/lib/host-sites";
import { addMembership, app, at, makeHost, nextPhone, resetDb, signIn, testHost, whileLosingAccess } from "@/test/helpers";

const CDN = "https://ik.imagekit.io/hbserenity-test";

describe("how a host's site looks, and where it is", () => {
  let admin: TestUser;

  beforeEach(async () => {
    await resetDb();
    admin = await signIn(nextPhone(), "admin");
  });

  afterEach(() => vi.unstubAllGlobals());

  function send(method: string, path: string, body?: object, headers: object = {}) {
    return app.request(path, {
      method,
      headers: { "content-type": "application/json", ...admin.headers, ...headers },
      ...(body && { body: JSON.stringify(body) }),
    });
  }

  const profile = async (headers = {}) => (await app.request("/host", { headers })).json();

  describe("the colour", () => {
    it("is part of the public profile, written one way", async () => {
      const res = await send("PATCH", "/host", { brandColour: " #7A2E1D " });

      expect(res.status).toBe(200);
      expect((await profile()).brandColour).toBe("#7a2e1d");
    });

    it("goes back to ours when emptied", async () => {
      await send("PATCH", "/host", { brandColour: "#7a2e1d" });
      await send("PATCH", "/host", { brandColour: "" });

      expect((await profile()).brandColour).toBeNull();
    });

    it.each([
      ["one white text cannot be read on", "#ffd400", /too light/],
      ["a name", "red", /#/],
      ["something else for the page's styles", "#000;}body{display:none", /#/],
    ])("refuses %s, and says why", async (_case, brandColour, reason) => {
      const res = await send("PATCH", "/host", { brandColour });

      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].message).toMatch(reason);
    });
  });

  describe("the logo", () => {
    /** ImageKit, holding these files. Answers with what it was asked to delete. */
    function imageKit(files: Record<string, string>, deleteStatus = 204) {
      const deleted: string[] = [];
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const id = String(input).match(/\/files\/([^/]+)/)![1];
        if (init?.method === "DELETE") {
          deleted.push(id);
          return new Response(null, { status: deleteStatus });
        }
        return files[id]
          ? Response.json({ fileId: id, url: `${CDN}${files[id]}`, filePath: files[id] })
          : new Response(null, { status: 404 });
      }));
      return deleted;
    }

    const logoPath = (name: string, host = testHost) => `/hosts/${host.id}/site/${name}`;

    it("is uploaded to a folder of this host's own", async () => {
      const res = await send("POST", "/host/logo/upload-auth", { fileName: "logo.png" });

      expect(res.status).toBe(200);
      expect((await res.json()).fields).toMatchObject({
        folder: `/hosts/${testHost.id}/site`,
        fileName: expect.stringMatching(/^[0-9a-f]{8}-logo\.png$/),
      });
    });

    it("shows once saved, and its file goes when it is replaced or removed", async () => {
      const deleted = imageKit({ first: logoPath("a.png"), second: logoPath("b.png") });

      expect((await send("PUT", "/host/logo", { fileId: "first" })).status).toBe(200);
      expect((await profile()).logoUrl).toBe(`${CDN}${logoPath("a.png")}`);
      expect(deleted).toEqual([]);

      await send("PUT", "/host/logo", { fileId: "second" });
      expect((await profile()).logoUrl).toBe(`${CDN}${logoPath("b.png")}`);
      expect(deleted).toEqual(["first"]);

      expect((await send("DELETE", "/host/logo")).status).toBe(200);
      expect((await profile()).logoUrl).toBeNull();
      expect(deleted).toEqual(["first", "second"]);
    });

    it("does not delete the file when the same one is saved again", async () => {
      const deleted = imageKit({ first: logoPath("a.png") });
      await send("PUT", "/host/logo", { fileId: "first" });
      await send("PUT", "/host/logo", { fileId: "first" });

      expect(deleted).toEqual([]);
    });

    it("changes even if ImageKit will not delete the old one", async () => {
      imageKit({ first: logoPath("a.png"), second: logoPath("b.png") }, 500);
      await send("PUT", "/host/logo", { fileId: "first" });

      expect((await send("PUT", "/host/logo", { fileId: "second" })).status).toBe(200);
    });

    it("stays when whoever is changing it loses their access meanwhile", async () => {
      const deleted = imageKit({ first: logoPath("a.png"), second: logoPath("b.png") });
      await send("PUT", "/host/logo", { fileId: "first" });

      expect((await whileLosingAccess(admin, () => send("PUT", "/host/logo", { fileId: "second" }))).status).toBe(403);
      expect((await profile()).logoUrl).toBe(`${CDN}${logoPath("a.png")}`);

      await db.update(memberships).set({ isActive: true });
      expect((await whileLosingAccess(admin, () => send("DELETE", "/host/logo"))).status).toBe(403);
      expect((await profile()).logoUrl).toBe(`${CDN}${logoPath("a.png")}`);
      expect(deleted).toEqual([]);
    });

    // Saving a logo deletes the one before, so accepting any file at all would
    // let a host destroy another's, or a photo of their own homes.
    it("is only ever a file uploaded as this host's logo", async () => {
      const other = await makeHost();
      imageKit({ theirs: logoPath("a.png", other), photo: `/hosts/${testHost.id}/a-home/a.png` });

      for (const fileId of ["theirs", "photo", "unknown"])
        expect((await send("PUT", "/host/logo", { fileId })).status, fileId).toBe(422);

      expect((await profile()).logoUrl).toBeNull();
    });
  });

  describe("the address", () => {
    const move = (subdomain: string, headers = {}) => send("PUT", "/host/address", { subdomain }, headers);

    it("moves, and the old one says where to", async () => {
      const old = testHost.subdomain;

      const res = await move("New-Name");

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ subdomain: "new-name" });
      expect((await profile(at({ subdomain: "new-name" }))).name).toBe(testHost.name);

      const former = await app.request("/properties", { headers: at({ subdomain: old }) });
      expect(former.status).toBe(410);
      expect(await former.json()).toMatchObject({ subdomain: "new-name" });
    });

    it("leads from every old address straight to the present one", async () => {
      const first = testHost.subdomain;
      await move("second");
      await move("third", at({ subdomain: "second" }));

      for (const subdomain of [first, "second"])
        expect((await profile(at({ subdomain }))).subdomain, subdomain).toBe("third");
    });

    it("can go back to an old one", async () => {
      const first = testHost.subdomain;
      await move("second");

      expect((await move(first, at({ subdomain: "second" }))).status).toBe(200);
      expect((await app.request("/properties", { headers: at({ subdomain: first }) })).status).toBe(200);
      expect((await app.request("/properties", { headers: at({ subdomain: "second" }) })).status).toBe(410);
    });

    it("cannot be one another host has, or had", async () => {
      const other = await makeHost({ subdomain: "theirs" });
      expect((await move("theirs")).status).toBe(409);

      await db.update(hosts).set({ subdomain: "theirs-now" }).where(eq(hosts.id, other.id));
      expect((await move("theirs")).status).toBe(409);
      expect((await profile()).subdomain).toBe(testHost.subdomain);
    });

    it("stays when whoever is moving it loses their access meanwhile", async () => {
      // Running another host is no reason to be let through at this one.
      await addMembership(admin.id, (await makeHost()).id);

      const res = await whileLosingAccess(admin, () => move("mine-now"));

      expect(res.status).toBe(403);
      expect((await profile()).subdomain).toBe(testHost.subdomain);
    });

    it("goes to one host when two ask for it at once", async () => {
      const other = await makeHost();
      const theirAdmin = await signIn(nextPhone());
      await addMembership(theirAdmin.id, other.id);

      const answers = await Promise.all([
        move("wanted"),
        move("wanted", { ...theirAdmin.headers, ...at(other) }),
      ]);

      expect(answers.map(res => res.status).sort()).toEqual([200, 409]);
    });

    it("cannot be changed for ever, but an old one can still be taken back", async () => {
      const first = testHost.subdomain;
      let present = first;

      for (let n = 2; n <= MAX_ADDRESSES_PER_HOST; n++) {
        expect((await move(`name-${n}`, at({ subdomain: present }))).status).toBe(200);
        present = `name-${n}`;
      }

      expect((await move("one-more", at({ subdomain: present }))).status).toBe(409);
      expect((await move(first, at({ subdomain: present }))).status).toBe(200);
    });

    it("cannot be a reserved one", async () => {
      expect((await move("www")).status).toBe(422);
    });
  });
});
