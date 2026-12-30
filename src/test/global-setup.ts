/* eslint-disable node/no-process-env */
import { execSync } from "node:child_process";
import { Client } from "pg";

/**
 * Runs once before the whole suite: brings the disposable test database
 * (:5433, tmpfs) up to the current migration head. drizzle-kit tracks what it
 * has applied, so this is idempotent across runs while the container lives.
 */
export default async function setup() {
  if (process.env.NODE_ENV !== "test")
    throw new Error("Test global-setup ran outside NODE_ENV=test");

  // The migrations grant privileges to these roles, so without them the failure
  // would be a drizzle-kit stack trace about a role nobody has heard of.
  const { default: env } = await import("../env");
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  const { rows } = await client.query(
    "SELECT rolname FROM pg_roles WHERE rolname IN ('rentals_app', 'rentals_auth')",
  ).finally(() => client.end());

  if (rows.length < 2)
    throw new Error("The test database is missing the roles in db/roles.sql. Run ./dev.sh first.");

  execSync("./node_modules/.bin/drizzle-kit migrate", {
    stdio: "inherit",
    env: { ...process.env, NODE_ENV: "test" },
  });
}
