import { eq } from "drizzle-orm";
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import db from "@/db";
import { propertyImages } from "@/db/schema";
import { uploadAuth } from "@/lib/imagekit";
import {
  addMembership,
  app,
  at,
  makeHost,
  makeProperty,
  nextPhone,
  resetDb,
  signIn,
  testHost,
  whileLosingAccess,
} from "@/test/helpers";

const ENDPOINT = "https://ik.imagekit.io/hbserenity-test";

function imageUrl(name: string) {
  return `${ENDPOINT}/${name}`;
}

/**
 * Stands in for ImageKit.
 *
 * Attaching resolves the fileId against the API rather than trusting the url
 * beside it, so the fake has to know which id holds which file — a mock that
 * answered every lookup identically would let a mismatched pair through and
 * the test would prove nothing.
 */
function mockImageKit(files: Record<string, string> = {
  "file-a": imageUrl("a.jpg"),
  "file-b": imageUrl("b.jpg"),
}, folder = `/hosts/${testHost.id}/home`) {
  const fn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const requested = String(input);
    const details = requested.match(/\/files\/([^/]+)\/details$/);

    if (details) {
      const id = decodeURIComponent(details[1]);
      const url = files[id];

      if (!url)
        return new Response(JSON.stringify({ message: "No file found" }), { status: 404 });

      return new Response(
        JSON.stringify({ fileId: id, url, filePath: `${folder}/${url.split("/").at(-1)}` }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (init?.method === "DELETE")
      return new Response(null, { status: 204 });

    return new Response(null, { status: 404 });
  });

  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("property images", () => {
  let admin: TestUser;
  let guest: TestUser;
  let propertyId: string;

  beforeEach(async () => {
    await resetDb();
    admin = await signIn(nextPhone(), "admin");
    guest = await signIn(nextPhone());
    const property = await makeProperty();
    propertyId = property.id;
    mockImageKit();
  });

  afterEach(() => vi.unstubAllGlobals());

  function attach(user: TestUser, body: object, id = propertyId) {
    return app.request(`/properties/${id}/images`, {
      method: "POST",
      headers: { "content-type": "application/json", ...user.headers },
      body: JSON.stringify(body),
    });
  }

  const uploadAuthFor = (user: TestUser, id = propertyId, body: object = { fileName: "a.jpg" }) =>
    app.request(`/properties/${id}/images/upload-auth`, {
      method: "POST",
      headers: { "content-type": "application/json", ...user.headers },
      body: JSON.stringify(body),
    });

  /** What a token says, once its signature is shown to be ImageKit's kind. */
  function readToken(token: string) {
    const [header, payload, signature] = token.split(".");

    // Recomputed here rather than trusting the handler's own arithmetic: a
    // signature ImageKit rejects makes every upload fail.
    expect(signature).toBe(
      createHmac("sha256", "private_test_key").update(`${header}.${payload}`).digest("base64url"),
    );

    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    return { header: read(header), payload: read(payload) };
  }

  describe("upload credentials", () => {
    // The token authorises an upload into the account, so who can get one
    // matters as much as whether it is correct.
    it("401s anonymously and 403s a guest", async () => {
      const anon = await app.request(`/properties/${propertyId}/images/upload-auth`, {
        method: "POST",
      });
      expect(anon.status).toBe(401);
      expect((await uploadAuthFor(guest)).status).toBe(403);
    });

    it("404s a property that does not exist, before signing anything", async () => {
      const res = await uploadAuthFor(admin, "4651e634-a530-4484-9b09-9616a28f35e3");
      expect(res.status).toBe(404);
    });

    it("signs a token the way ImageKit's V2 upload verifies it", async () => {
      const res = await uploadAuthFor(admin);
      expect(res.status).toBe(200);

      const auth = await res.json();
      expect(auth.uploadUrl).toBe("https://upload.imagekit.io/api/v2/files/upload");

      const { header } = readToken(auth.fields.token);
      expect(header).toEqual({ alg: "HS256", typ: "JWT", kid: "public_test_key" });
    });

    // The whole point of V2. A parameter left out of the token is one the
    // browser is free to choose, and every host shares this account.
    it("signs every field of the upload, so none can be changed", async () => {
      const { fields: { token, ...fields } } = await (await uploadAuthFor(admin)).json();
      const { payload: { iat, exp, ...signed } } = readToken(token);

      expect(signed).toEqual(fields);
      expect(exp).toBeGreaterThan(iat);
      expect(fields).toEqual({
        fileName: expect.stringMatching(/^[0-9a-f]{8}-a\.jpg$/),
        folder: `/hosts/${testHost.id}/${propertyId}`,
        useUniqueFileName: "true",
        overwriteFile: "false",
      });
    });

    it.each([
      ["../../other/a.jpg", "_.._other_a.jpg"],
      ["/hosts/other/a.jpg", "_hosts_other_a.jpg"],
      ["sitting room (1).jpg", "sitting_room__1_.jpg"],
      ["...", "photo"],
    ])("keeps a file called %s inside the folder", async (fileName, expected) => {
      const { fields } = await (await uploadAuthFor(admin, propertyId, { fileName })).json();

      expect(fields.fileName.replace(/^[0-9a-f]{8}-/, "")).toBe(expected);
      expect(fields.folder).toBe(`/hosts/${testHost.id}/${propertyId}`);
    });

    // ImageKit takes a token once. Phones call every photo `image.jpg`, so two
    // chosen together differ in nothing but what we add.
    it("gives two photos of the same name a token each, in the same second", async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());

      const [one, two] = [uploadAuth, uploadAuth].map(sign =>
        sign({ hostId: testHost.id, folder: propertyId, fileName: "image.jpg" }));

      vi.mocked(Date.now).mockRestore();
      expect(two.expire).toBe(one.expire);
      expect(two.fields.token).not.toBe(one.fields.token);
    });

    it("422s without a file name", async () => {
      expect((await uploadAuthFor(admin, propertyId, {})).status).toBe(422);
    });

    it("expires the credentials within minutes, not hours", async () => {
      const { expire, fields } = await (await uploadAuthFor(admin)).json();
      const secondsAway = expire - Math.floor(Date.now() / 1000);

      expect(readToken(fields.token).payload.exp).toBe(expire);
      expect(secondsAway).toBeGreaterThan(0);
      expect(secondsAway).toBeLessThanOrEqual(15 * 60);
    });
  });

  describe("attaching", () => {
    it("attaches a photo and shows it on the listing", async () => {
      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });
      expect(res.status).toBe(201);

      const listing = await (await app.request(`/properties/${propertyId}`)).json();
      expect(listing.images).toHaveLength(1);
      expect(listing.images[0].url).toBe(imageUrl("a.jpg"));
    });

    it("403s a guest", async () => {
      const res = await attach(guest, { url: imageUrl("a.jpg"), fileId: "file-a" });
      expect(res.status).toBe(403);
    });

    // An unchecked url lets a listing be pointed at any host on the internet,
    // including one that serves something else later.
    it.each([
      "https://evil.test/pixel.gif",
      "https://ik.imagekit.io/someone-else/a.jpg",
      "http://ik.imagekit.io/hbserenity-test/a.jpg",
    ])("422s a url that is not on this account's endpoint: %s", async (url) => {
      const res = await attach(admin, { url, fileId: "file-x" });
      expect(res.status).toBe(422);
    });

    // Removing a photo deletes its file, so attaching another host's file would
    // be a way to destroy it. The url is on the endpoint and matches the id, so
    // only the folder gives it away.
    it("422s a file from another host's folder, and lets that host attach it", async () => {
      const other = await makeHost();
      const theirs = await makeProperty({ hostId: other.id });
      mockImageKit(undefined, `/hosts/${other.id}/${theirs.id}`);

      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });
      expect(res.status).toBe(422);
      expect(await db.select().from(propertyImages)).toHaveLength(0);

      const owner = await signIn(nextPhone());
      await addMembership(owner.id, other.id);
      const own = await app.request(`/properties/${theirs.id}/images`, {
        method: "POST",
        headers: { "content-type": "application/json", ...owner.headers, ...at(other) },
        body: JSON.stringify({ url: imageUrl("a.jpg"), fileId: "file-a" }),
      });
      expect(own.status).toBe(201);
    });

    // One host's id can begin with another's only if the check stops short of
    // the slash.
    it("422s a folder whose name merely starts the same", async () => {
      mockImageKit(undefined, `/hosts/${testHost.id}-other/home`);

      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });
      expect(res.status).toBe(422);
    });

    // Replacing a logo deletes its file, and so does removing a photo. One file
    // used as both would be lost to the other.
    it("422s this host's own logo", async () => {
      mockImageKit(undefined, `/hosts/${testHost.id}/site`);

      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });
      expect(res.status).toBe(422);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    it("409s the same upload submitted twice", async () => {
      await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });
      const again = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });

      expect(again.status).toBe(409);
    });

    it("404s a property that does not exist", async () => {
      const res = await attach(
        admin,
        { url: imageUrl("a.jpg"), fileId: "file-a" },
        "4651e634-a530-4484-9b09-9616a28f35e3",
      );
      expect(res.status).toBe(404);
    });

    // A same-host neighbouring account. A plain prefix test accepts these,
    // because "/hbserenity-test" is a prefix of "/hbserenity-test-other".
    it.each([
      `https://ik.imagekit.io/hbserenity-test-other/a.jpg`,
      `https://ik.imagekit.io/hbserenity-testing/a.jpg`,
    ])("422s a neighbouring account's path: %s", async (url) => {
      // Reported by ImageKit too, so the url/fileId comparison agrees and the
      // endpoint guard is the only thing left that can reject it.
      mockImageKit({ "file-a": url });

      const res = await attach(admin, { url, fileId: "file-a" });

      expect(res.status).toBe(422);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    // The url and the fileId arrive as separate claims and nothing makes them
    // agree. Stored mismatched, deleting the record would remove the unrelated
    // file and leave the displayed one orphaned on the CDN.
    it("422s a url paired with another file's id", async () => {
      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-b" });

      expect(res.status).toBe(422);
      expect(JSON.stringify(await res.json())).toMatch(/does not belong/i);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    it("422s a fileId ImageKit has never heard of", async () => {
      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "no-such-file" });

      expect(res.status).toBe(422);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    // ImageKit is the authority on where its own file lives.
    it("stores the url ImageKit reports, not the one submitted", async () => {
      mockImageKit({ "file-a": imageUrl("canonical.jpg") });

      const res = await attach(admin, {
        url: `${imageUrl("canonical.jpg")}?tr=w-400`,
        fileId: "file-a",
      });

      expect(res.status).toBe(201);
      expect((await res.json()).url).toBe(imageUrl("canonical.jpg"));
    });

    it("adds nothing for somebody who loses their access meanwhile", async () => {
      const res = await whileLosingAccess(admin, () => attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" }));

      expect(res.status).toBe(403);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    // Storing an unverified pair would be worse than refusing the request.
    it("502s rather than storing anything when ImageKit is unreachable", async () => {
      vi.stubGlobal("fetch", vi.fn<typeof fetch>()
        .mockRejectedValue(new Error("network down")));

      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });

      expect(res.status).toBe(502);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });
  });

  describe("the cover photo", () => {
    it("moves the cover rather than ending up with two", async () => {
      await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a", isCover: true });
      await attach(admin, { url: imageUrl("b.jpg"), fileId: "file-b", isCover: true });

      const covers = await db.select()
        .from(propertyImages)
        .where(eq(propertyImages.isCover, true));

      expect(covers).toHaveLength(1);
      expect(covers[0].fileId).toBe("file-b");
    });

    it("moves the cover on patch", async () => {
      const first = await (await attach(admin, {
        url: imageUrl("a.jpg"),
        fileId: "file-a",
        isCover: true,
      })).json();
      const second = await (await attach(admin, {
        url: imageUrl("b.jpg"),
        fileId: "file-b",
      })).json();

      const res = await app.request(`/property-images/${second.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...admin.headers },
        body: JSON.stringify({ isCover: true }),
      });
      expect(res.status).toBe(200);

      const rows = await db.select().from(propertyImages);
      expect(rows.find(r => r.id === first.id)!.isCover).toBe(false);
      expect(rows.find(r => r.id === second.id)!.isCover).toBe(true);
    });

    it("stays when whoever is moving it loses their access meanwhile", async () => {
      const { id } = await (await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" })).json();

      const res = await whileLosingAccess(admin, () => app.request(`/property-images/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...admin.headers },
        body: JSON.stringify({ isCover: true }),
      }));

      expect(res.status).toBe(403);
      expect((await db.select().from(propertyImages))[0].isCover).toBe(false);
    });

    // Two requests both read "no other cover" and both promote. The partial
    // unique index is what actually stops it; the clear-then-set is only for
    // the ordinary case.
    it("cannot end up with two covers under concurrency", async () => {
      const a = await (await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" })).json();
      const b = await (await attach(admin, { url: imageUrl("b.jpg"), fileId: "file-b" })).json();

      const setCover = (id: string) => Promise.resolve(
        app.request(`/property-images/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", ...admin.headers },
          body: JSON.stringify({ isCover: true }),
        }),
      );

      const results = await Promise.all([setCover(a.id), setCover(b.id)]);

      // Whoever loses the race must lose cleanly — a 409, never a 500.
      for (const res of results)
        expect([200, 409]).toContain(res.status);

      const covers = await db.select()
        .from(propertyImages)
        .where(eq(propertyImages.isCover, true));

      expect(covers).toHaveLength(1);
    });
  });

  describe("removing", () => {
    async function attached() {
      const res = await attach(admin, { url: imageUrl("a.jpg"), fileId: "file-a" });
      return res.json();
    }

    const remove = (id: string) => app.request(`/property-images/${id}`, {
      method: "DELETE",
      headers: admin.headers,
    });

    it("deletes the file from ImageKit, then the record", async () => {
      const image = await attached();
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);

      const res = await remove(image.id);
      expect(res.status).toBe(204);

      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toContain("/files/file-a");
      expect(init?.method).toBe("DELETE");

      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    // "Already gone" is the outcome we wanted, so a retry after a partial
    // failure must not be stuck forever.
    it("treats a 404 from ImageKit as already deleted", async () => {
      const image = await attached();
      vi.stubGlobal("fetch", vi.fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 404 })));

      expect((await remove(image.id)).status).toBe(204);
      expect(await db.select().from(propertyImages)).toHaveLength(0);
    });

    // The one that matters: dropping the row anyway would leave a file on the
    // CDN with no id recorded anywhere, billed and unfindable.
    it("keeps the record when ImageKit refuses, and says so", async () => {
      const image = await attached();
      vi.stubGlobal("fetch", vi.fn<typeof fetch>()
        .mockResolvedValue(new Response("nope", { status: 500 })));

      const res = await remove(image.id);
      expect(res.status).toBe(502);

      const rows = await db.select().from(propertyImages);
      expect(rows).toHaveLength(1);
      expect(rows[0].fileId).toBe("file-a");
    });

    it("keeps the record when ImageKit cannot be reached at all", async () => {
      const image = await attached();
      vi.stubGlobal("fetch", vi.fn<typeof fetch>()
        .mockRejectedValue(new Error("network down")));

      expect((await remove(image.id)).status).toBe(502);
      expect(await db.select().from(propertyImages)).toHaveLength(1);
    });

    // A deleted file cannot be brought back.
    it("deletes no file for somebody who loses their access meanwhile", async () => {
      const image = await attached();
      const imageKit = mockImageKit();

      const res = await whileLosingAccess(admin, () => remove(image.id));

      expect(res.status).toBe(403);
      expect(imageKit).not.toHaveBeenCalled();
      expect(await db.select().from(propertyImages)).toHaveLength(1);
    });

    it("404s an image that does not exist", async () => {
      const res = await remove("4651e634-a530-4484-9b09-9616a28f35e3");
      expect(res.status).toBe(404);
    });

    it("403s a guest", async () => {
      const image = await attached();
      const res = await app.request(`/property-images/${image.id}`, {
        method: "DELETE",
        headers: guest.headers,
      });
      expect(res.status).toBe(403);
    });
  });
});
