/* eslint-disable node/no-process-env */
import { config } from "dotenv";
import { expand } from "dotenv-expand";
import path from "node:path";
import { z } from "zod";

expand(config({
  path: path.resolve(
    process.cwd(),
    process.env.NODE_ENV === "test" ? ".env.test" : ".env",
  ),
}));

/**
 * What production cannot run without. Optional in dev and test so the API boots
 * there without them.
 *
 * No M-Pesa keys or paybill: those belong to each host, who is paid directly on
 * their own number, and live encrypted on the host's row. What production needs
 * is the key they are encrypted under, and the address Safaricom answers to.
 */
const PRODUCTION_REQUIRED = [
  "CREDENTIALS_ENCRYPTION_KEY",
  "MPESA_CALLBACK_BASE_URL",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "IMAGEKIT_PUBLIC_KEY",
  "IMAGEKIT_PRIVATE_KEY",
  "IMAGEKIT_URL_ENDPOINT",
] as const;

/** What it takes to be paid by hosts. See PLATFORM_MPESA_SHORTCODE. */
const PLATFORM_MPESA = [
  "PLATFORM_MPESA_SHORTCODE",
  "PLATFORM_MPESA_CONSUMER_KEY",
  "PLATFORM_MPESA_CONSUMER_SECRET",
  "PLATFORM_MPESA_PASSKEY",
] as const;

/**
 * One half of a connection string's login, or undefined if it isn't there.
 *
 * Read as the driver reads it (pg-connection-string), or the checks below would
 * pass one role while it connects as another: `?user=` and `?password=` win over
 * the login before the host, and the last of several wins over the others.
 */
function dsnPart(dsn: string | undefined, part: "username" | "password") {
  if (!dsn)
    return undefined;
  try {
    const url = new URL(dsn);
    const inQuery = url.searchParams.getAll(part === "username" ? "user" : "password").at(-1);
    return inQuery || decodeURIComponent(url[part]) || undefined;
  }
  catch {
    return undefined;
  }
}

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(9999),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),

  // --- Data stores ---
  /**
   * The OWNER connection: migrations, the test harness, the operator's pages.
   * Exempt from row-level security, so nothing that serves a host may use it.
   */
  DATABASE_URL: z.url(),
  /**
   * The connection every host's request runs on (`rentals_app`, db/roles.sql).
   * Subject to row-level security, so it must be a different role from the
   * owner: a deployment that pointed both at one role would look healthy and
   * keep no host apart from another. Checked below.
   */
  APP_DATABASE_URL: z.url(),
  /** Better Auth's own connection (`rentals_auth`): the only one that can read sessions. */
  AUTH_DATABASE_URL: z.url(),
  TEST_DATABASE_URL: z.url().optional(),
  TEST_APP_DATABASE_URL: z.url().optional(),
  TEST_AUTH_DATABASE_URL: z.url().optional(),
  REDIS_URL: z.url(),

  // --- Auth (Better Auth) ---
  BETTER_AUTH_SECRET: z.string().min(32, "Must be at least 32 characters"),
  BETTER_AUTH_URL: z.url(),

  /**
   * The domain hosts live under: `serenity.example.co.ke` is Serenity's site
   * when this is `example.co.ke`. Needs wildcard DNS and a wildcard TLS
   * certificate. Locally it is `localhost`, which browsers resolve for any
   * subdomain, so `serenity.localhost:9999` just works.
   */
  ROOT_DOMAIN: z.string().min(1).default("localhost"),

  // --- M-Pesa ---
  // Picks the Daraja host: sandbox.safaricom.co.ke vs api.safaricom.co.ke.
  // Each host's own keys and paybill are on the host's row, not here.
  MPESA_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  /**
   * Base64 of 32 random bytes, encrypting each host's Daraja credentials.
   * Generate with:
   *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   *
   * Losing it means every host has to enter their M-Pesa keys again.
   */
  CREDENTIALS_ENCRYPTION_KEY: z.string().optional(),
  /**
   * The public address Safaricom posts payment results to, without a path:
   * `https://example.co.ke`. Each host gets their own unguessable path under it.
   */
  MPESA_CALLBACK_BASE_URL: z.url().optional(),
  /**
   * Comma-separated Safaricom source IPs permitted to POST the callback.
   * Safaricom does not sign callbacks, so this is one of the few things that
   * distinguishes a real one. Optional because the published list changes;
   * when empty the endpoint relies on its other checks instead.
   */
  MPESA_CALLBACK_ALLOWED_IPS: z.string().optional(),

  // --- What hosts pay (lib/billing.ts) ---
  /**
   * What a host pays each month, in whole shillings. Leaving it out turns
   * charging off altogether: nobody has a trial that ends, and nobody's
   * bookings stop, even a host with a date already on their row.
   */
  HOST_MONTHLY_PRICE_KES: z.coerce.number().int().positive().optional(),
  /** Free days for a new host, before the first payment is due. */
  HOST_TRIAL_DAYS: z.coerce.number().int().min(0).max(365).default(30),
  /** Days after the last paid day before a host stops taking new bookings. */
  HOST_GRACE_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  /**
   * OUR paybill, which hosts pay us on: all four or none. Nothing to do with
   * what guests pay, which goes to each host's own number. Without them a host
   * cannot pay in the app, and the operator records what they pay by hand.
   */
  PLATFORM_MPESA_SHORTCODE: z.string().optional(),
  PLATFORM_MPESA_CONSUMER_KEY: z.string().optional(),
  PLATFORM_MPESA_CONSUMER_SECRET: z.string().optional(),
  PLATFORM_MPESA_PASSKEY: z.string().optional(),
  /** Set when ours is a till: the number above is then its store number. */
  PLATFORM_MPESA_TILL: z.string().optional(),

  /**
   * How many of your own proxies sit in front of the app.
   *
   * 0 (default) means it is exposed directly, so X-Forwarded-For is ignored
   * entirely — trusting it would let anyone reset their own rate limit by
   * rotating the header. Set to the real number of hops when deployed behind
   * a load balancer; setting it too high reintroduces the bypass.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

  /**
   * Comma-separated addresses allowed to have written X-Forwarded-For.
   *
   * TRUST_PROXY_HOPS on its own assumes every request came through your proxy.
   * If the app is also reachable directly, an attacker connects to it and
   * supplies their own chain. Either make direct access impossible at the
   * network layer, or list the proxy addresses here.
   */
  TRUSTED_PROXY_IPS: z.string().optional(),

  // --- Google sign-in (optional; enabled only when both are present) ---
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  // --- Email (Resend) ---
  RESEND_API_KEY: z.string().optional(),
  /** From-address for verification mail. Required alongside RESEND_API_KEY. */
  RESEND_FROM_EMAIL: z.string().optional(),

  // --- Image CDN (ImageKit) ---
  IMAGEKIT_PUBLIC_KEY: z.string().optional(),
  IMAGEKIT_PRIVATE_KEY: z.string().optional(),
  IMAGEKIT_URL_ENDPOINT: z.url().optional(),
})
  .superRefine((input, ctx) => {
    if (input.NODE_ENV === "production") {
      for (const key of PRODUCTION_REQUIRED) {
        if (!input[key]) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Must be set when NODE_ENV is 'production'",
          });
        }
      }

      if (input.MPESA_CALLBACK_BASE_URL && !input.MPESA_CALLBACK_BASE_URL.startsWith("https://")) {
        ctx.addIssue({
          code: "custom",
          path: ["MPESA_CALLBACK_BASE_URL"],
          message: "Must be a publicly reachable HTTPS URL",
        });
      }

      // db/roles.sql gives each restricted role its own name as its password,
      // which is public in this repository. A missed ALTER ROLE must stop the
      // boot, not ship.
      for (const key of ["APP_DATABASE_URL", "AUTH_DATABASE_URL"] as const) {
        const role = dsnPart(input[key], "username");
        if (role && dsnPart(input[key], "password") === role) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Must not use the development password from db/roles.sql in production",
          });
        }
      }
    }

    // Paired credentials are checked in every environment, not just
    // production. Half a pair silently disables the feature — Google simply
    // isn't offered, email verification quietly isn't required — which is
    // precisely the failure you'd waste time debugging locally.
    if (Boolean(input.RESEND_API_KEY) !== Boolean(input.RESEND_FROM_EMAIL)) {
      ctx.addIssue({
        code: "custom",
        path: ["RESEND_FROM_EMAIL"],
        message: "Set both RESEND_API_KEY and RESEND_FROM_EMAIL, or neither",
      });
    }

    if (Boolean(input.GOOGLE_CLIENT_ID) !== Boolean(input.GOOGLE_CLIENT_SECRET)) {
      ctx.addIssue({
        code: "custom",
        path: ["GOOGLE_CLIENT_SECRET"],
        message: "Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither",
      });
    }

    // Half of it would take a host as far as the payment form and then fail.
    const missing = PLATFORM_MPESA.filter(key => !input[key]);
    if (missing.length > 0 && (missing.length < PLATFORM_MPESA.length || input.PLATFORM_MPESA_TILL)) {
      for (const key of missing) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Set all of PLATFORM_MPESA_SHORTCODE, _CONSUMER_KEY, _CONSUMER_SECRET and _PASSKEY, or none",
        });
      }
    }

    // Guard against a stray `pnpm test` running against — and truncating —
    // the development database.
    for (const key of ["TEST_DATABASE_URL", "TEST_APP_DATABASE_URL", "TEST_AUTH_DATABASE_URL"] as const) {
      if (input.NODE_ENV === "test" && !input[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Must be set when NODE_ENV is 'test'",
        });
      }
    }

    /*
     * Three connections, three roles.
     *
     * If APP_DATABASE_URL points at the owner, every policy silently stops
     * applying and one host can read another's guests, with no error anywhere.
     * So it fails at boot. A missing username is refused too: libpq would fill
     * it in from the environment, for all three alike, and there would be
     * nothing here to compare.
     *
     * In test it is the test database's three, which the transform below puts in
     * place of the others.
     */
    const inUse = input.NODE_ENV === "test"
      ? ["TEST_DATABASE_URL", "TEST_APP_DATABASE_URL", "TEST_AUTH_DATABASE_URL"] as const
      : ["DATABASE_URL", "APP_DATABASE_URL", "AUTH_DATABASE_URL"] as const;

    const seen = new Map<string, string>();
    for (const key of inUse) {
      const dsn = input[key];
      // Only a test one can be missing here, and that is reported above.
      if (!dsn)
        continue;

      const role = dsnPart(dsn, "username");
      const usedBy = role ? seen.get(role) : undefined;

      if (!role || usedBy) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: role
            ? `Must connect as a different role from ${usedBy} (both are '${role}'). See db/roles.sql.`
            : "Must name its role: postgresql://ROLE:password@host/db",
        });
        continue;
      }

      seen.set(role, key);
    }
  })
  .transform(input => ({
    ...input,
    // In test these resolve to the disposable test database, so no caller has
    // to remember the distinction. The refinement above made them required.
    ...(input.NODE_ENV === "test" && {
      DATABASE_URL: input.TEST_DATABASE_URL!,
      APP_DATABASE_URL: input.TEST_APP_DATABASE_URL!,
      AUTH_DATABASE_URL: input.TEST_AUTH_DATABASE_URL!,
    }),
  }));

export type env = z.infer<typeof EnvSchema>;

/**
 * `KEY=` in a .env file means "not set", and .env.example has many. Left as an
 * empty string it is not a valid address or number, and the boot would fail
 * over a setting nobody filled in.
 */
const given = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => value !== ""),
);

// eslint-disable-next-line ts/no-redeclare
const { data: env, error } = EnvSchema.safeParse(given);

if (error) {
  console.error("❌ Invalid env:");
  console.error(JSON.stringify(z.flattenError(error).fieldErrors, null, 2));
  process.exit(1);
}

export default env!;
