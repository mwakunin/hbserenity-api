/* eslint-disable node/no-process-env */
import process from "node:process";
import { describe, expect, it } from "vitest";

import { EnvSchema } from "./env";

const as = (role: string) => `postgresql://${role}:a-password@localhost:5432/rentals`;

/** What is wrong with these settings, by name. The rest are the test run's own. */
function problems(settings: Record<string, string | undefined>) {
  const given = Object.entries({ ...process.env, ...settings }).filter(([, value]) => value);
  const { error } = EnvSchema.safeParse(Object.fromEntries(given));

  return error?.issues.map(issue => issue.path.join(".")) ?? [];
}

/**
 * Connected as the owner, the policies that keep hosts apart do not apply, and
 * nothing else would say so.
 */
describe("the three database connections", () => {
  const apart = {
    DATABASE_URL: as("owner"),
    APP_DATABASE_URL: as("app"),
    AUTH_DATABASE_URL: as("auth"),
    TEST_DATABASE_URL: as("test_owner"),
    TEST_APP_DATABASE_URL: as("test_app"),
    TEST_AUTH_DATABASE_URL: as("test_auth"),
  };

  it.each(["development", "test"])("may each have a role of their own in %s", (NODE_ENV) => {
    expect(problems({ ...apart, NODE_ENV })).toEqual([]);
  });

  it.each([
    ["development", "APP_DATABASE_URL", as("owner")],
    ["development", "AUTH_DATABASE_URL", as("app")],
    ["development", "APP_DATABASE_URL", "postgresql://localhost:5432/rentals"],
    // The driver takes the last `?user=` over the login before the host.
    ["development", "APP_DATABASE_URL", `${as("app")}?user=owner`],
    ["development", "APP_DATABASE_URL", `${as("app")}?user=app&user=owner`],
    ["test", "TEST_APP_DATABASE_URL", as("test_owner")],
    ["test", "TEST_AUTH_DATABASE_URL", as("test_app")],
    ["test", "TEST_APP_DATABASE_URL", "postgresql://localhost:5432/rentals"],
    ["test", "TEST_APP_DATABASE_URL", undefined],
  ])("may not in %s when %s is %s", (NODE_ENV, key, value) => {
    expect(problems({ ...apart, NODE_ENV, [key]: value })).toEqual([key]);
  });

  it("may name their role after the address, as the driver allows", () => {
    const APP_DATABASE_URL = "postgresql://localhost:5432/rentals?user=app&password=a-password";

    expect(problems({ ...apart, NODE_ENV: "development", APP_DATABASE_URL })).toEqual([]);
  });

  describe("in production", () => {
    const production = { ...apart, NODE_ENV: "production", RESEND_API_KEY: "key", RESEND_FROM_EMAIL: "us@example.test" };

    it("may have passwords of their own", () => {
      expect(problems(production)).toEqual([]);
    });

    it.each([
      ["before the host", "postgresql://app:app@localhost:5432/rentals"],
      ["after the address", `${as("app")}?password=app`],
    ])("may not have the development one %s", (_case, APP_DATABASE_URL) => {
      expect(problems({ ...production, APP_DATABASE_URL })).toEqual(["APP_DATABASE_URL"]);
    });
  });
});
