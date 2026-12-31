import { describe, expect, it } from "vitest";

import { hostOriginPattern, linkAtCallersAddress, subdomainFrom } from "./subdomain";

/**
 * The value this returns picks whose homes, guests and money a request may touch, so the
 * cases that matter most are the ones where it must refuse.
 */
describe("subdomainFrom", () => {
  const root = "example.co.ke";

  it.each([
    ["serenity.example.co.ke", "serenity"],
    ["diani-villas.example.co.ke", "diani-villas"],
    ["coast2026.example.co.ke", "coast2026"],
    // Ports are routine locally and behind some proxies.
    ["serenity.example.co.ke:9999", "serenity"],
    // Host headers are not case-normalised by the client.
    ["Serenity.Example.Co.Ke", "serenity"],
    ["  serenity.example.co.ke  ", "serenity"],
  ])("resolves %s", (host, expected) => {
    expect(subdomainFrom(host, root)).toBe(expected);
  });

  it.each([
    ["undefined host", undefined],
    ["empty host", ""],
    // The root domain is the platform's own, not a host's.
    ["the apex domain", "example.co.ke"],
    ["a different domain", "serenity.example.com"],
    ["a domain that merely ends similarly", "notexample.co.ke"],
    // The dangerous one: anyone able to create a DNS record under a host's
    // name would otherwise inherit that host's session cookies.
    ["a nested subdomain", "evil.serenity.example.co.ke"],
    ["a leading-hyphen label", "-bad.example.co.ke"],
    ["a trailing-hyphen label", "bad-.example.co.ke"],
    ["an underscore", "not_valid.example.co.ke"],
    ["an empty label", ".example.co.ke"],
  ])("refuses %s", (_case, host) => {
    expect(subdomainFrom(host, root)).toBeNull();
  });

  it.each(["www", "api", "admin", "app", "static", "assets", "mail"])(
    "refuses the reserved name %s",
    (reserved) => {
      expect(subdomainFrom(`${reserved}.${root}`, root)).toBeNull();
    },
  );

  it("works against a single-label root, as local development uses", () => {
    expect(subdomainFrom("serenity.localhost:9999", "localhost")).toBe("serenity");
    expect(subdomainFrom("localhost:9999", "localhost")).toBeNull();
  });

  it("refuses an IPv6 literal", () => {
    expect(subdomainFrom("[::1]:9999", "localhost")).toBeNull();
  });
});

describe("hostOriginPattern", () => {
  it("follows the protocol and port the API is served on", () => {
    expect(hostOriginPattern("https://api.example.co.ke", "example.co.ke"))
      .toBe("https://*.example.co.ke");
    expect(hostOriginPattern("http://localhost:9999", "localhost"))
      .toBe("http://*.localhost:9999");
  });
});

/**
 * The link in a "confirm your email" message carries a token that signs the
 * person in, so it may only ever point at an address of ours.
 */
describe("linkAtCallersAddress", () => {
  const link = "https://example.co.ke/api/auth/verify-email?token=secret";
  const at = (origin: string | null | undefined) =>
    linkAtCallersAddress(link, origin, "https://example.co.ke", "example.co.ke");

  it("moves the link to the host's address the person is on", () => {
    expect(at("https://serenity.example.co.ke"))
      .toBe("https://serenity.example.co.ke/api/auth/verify-email?token=secret");
  });

  it.each([
    ["no origin", undefined],
    ["a stranger's domain", "https://evil.test"],
    ["a domain that merely ends similarly", "https://serenity.notexample.co.ke"],
    ["a stranger's domain with ours in front", "https://serenity.example.co.ke.evil.test"],
    ["a nested subdomain", "https://evil.serenity.example.co.ke"],
    ["an insecure origin", "http://serenity.example.co.ke"],
    ["another port", "https://serenity.example.co.ke:8443"],
    ["nonsense", "not a url"],
    ["the literal null a sandboxed page sends", "null"],
  ])("leaves it alone for %s", (_case, origin) => {
    expect(at(origin)).toBe(link);
  });
});
