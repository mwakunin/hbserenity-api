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
    ["test", "TEST_APP_DATABASE_URL", as("test_owner")],
    ["test", "TEST_AUTH_DATABASE_URL", as("test_app")],
    ["test", "TEST_APP_DATABASE_URL", "postgresql://localhost:5432/rentals"],
    ["test", "TEST_APP_DATABASE_URL", undefined],
  ])("may not in %s when %s is %s", (NODE_ENV, key, value) => {
    expect(problems({ ...apart, NODE_ENV, [key]: value })).toEqual([key]);
  });
});
