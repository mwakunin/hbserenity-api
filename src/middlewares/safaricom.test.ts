import { afterEach, beforeEach, describe, expect, it } from "vitest";

import realApp from "@/app";
import env from "@/env";
import { createRouter, createTestApp } from "@/lib/create-app";
import { MPESA_ACK } from "@/lib/mpesa";

import { fromSafaricom } from "./safaricom";

const SAFARICOM = "196.201.214.200";
const STRANGER = "203.0.113.9";

/** Says whether a request got past the middleware. Both answers are a 200. */
const router = createRouter();
router.post("/probe", fromSafaricom, c => c.json({ reached: true }));
const app = createTestApp(router);

/** Sent from `socket`, as Node reports whoever is at the other end. */
async function reaches(socket: string, forwarded: Record<string, string> = {}) {
  const res = await app.request(
    "/probe",
    { method: "POST", headers: { "content-type": "application/json", ...forwarded }, body: "{}" },
    { incoming: { socket: { remoteAddress: socket } } },
  );
  const body = await res.json();

  expect(res.status).toBe(200);
  if (!body.reached)
    expect(body).toEqual(MPESA_ACK);
  return Boolean(body.reached);
}

describe("what is posted to Safaricom's addresses", () => {
  const { MPESA_CALLBACK_ALLOWED_IPS, TRUST_PROXY_HOPS, TRUSTED_PROXY_IPS } = env;

  // Reached directly, with no proxy to believe, as the settings are by default.
  beforeEach(() => Object.assign(env, { TRUST_PROXY_HOPS: 0, TRUSTED_PROXY_IPS: undefined }));
  afterEach(() => Object.assign(env, { MPESA_CALLBACK_ALLOWED_IPS, TRUST_PROXY_HOPS, TRUSTED_PROXY_IPS }));

  it("may come from anywhere when no address is listed", async () => {
    expect(await reaches(STRANGER)).toBe(true);
  });

  it("is dropped when it comes from an address not listed", async () => {
    env.MPESA_CALLBACK_ALLOWED_IPS = `196.201.214.206, ${SAFARICOM}`;

    expect(await reaches(SAFARICOM)).toBe(true);
    expect(await reaches(STRANGER)).toBe(false);
  });

  // Node listens on IPv6 too, and then reports an IPv4 address inside one.
  it("is known by its address however Node writes it", async () => {
    env.MPESA_CALLBACK_ALLOWED_IPS = SAFARICOM;

    expect(await reaches(`::ffff:${SAFARICOM}`)).toBe(true);
    expect(await reaches(`::ffff:${STRANGER}`)).toBe(false);
  });

  it.each(["x-forwarded-for", "x-real-ip"])("is not let in by claiming an address in %s", async (header) => {
    env.MPESA_CALLBACK_ALLOWED_IPS = SAFARICOM;

    expect(await reaches(STRANGER, { [header]: SAFARICOM })).toBe(false);
  });

  it("is judged by what our own proxy says, and not by what came before it", async () => {
    env.MPESA_CALLBACK_ALLOWED_IPS = SAFARICOM;
    env.TRUST_PROXY_HOPS = 1;

    expect(await reaches("10.0.0.1", { "x-forwarded-for": SAFARICOM })).toBe(true);
    expect(await reaches("10.0.0.1", { "x-forwarded-for": `${SAFARICOM}, ${STRANGER}` })).toBe(false);
  });

  it("is not judged by a proxy that is not ours", async () => {
    env.MPESA_CALLBACK_ALLOWED_IPS = SAFARICOM;
    env.TRUST_PROXY_HOPS = 1;
    env.TRUSTED_PROXY_IPS = "10.0.0.1";

    expect(await reaches("::ffff:10.0.0.1", { "x-forwarded-for": SAFARICOM })).toBe(true);
    expect(await reaches(STRANGER, { "x-forwarded-for": SAFARICOM })).toBe(false);
  });

  // Anything but a 200 makes Safaricom send it again, and it will be no better.
  it.each([
    ["a guest's payment", "/mpesa/callback/some-token"],
    ["a host's", "/mpesa/callback/plan/some-token"],
  ])("is acknowledged when it is not JSON at all, for %s", async (_whose, path) => {
    for (const body of ["{", ""]) {
      const res = await realApp.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

      expect(res.status, `"${body}"`).toBe(200);
      expect(await res.json()).toEqual(MPESA_ACK);
    }
  });

  it.each([
    ["a guest's payment", "/mpesa/callback/some-token"],
    ["a host's", "/mpesa/callback/plan/some-token"],
  ])("is checked for its address too, for %s", async (_whose, path) => {
    const route = realApp.routes.filter(r => r.method === "POST" && r.path.replace(/:\w+/, "some-token") === path);

    expect(route.map(r => r.handler)).toContain(fromSafaricom);
  });
});
