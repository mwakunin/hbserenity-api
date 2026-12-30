import type { Context } from "hono";

import { and, eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppDb } from "@/db";
import type { AsHost } from "@/db/tenant-transaction";
import type { AtHostBindings, AuthUser, CurrentHost, HostBindings, HostMembership, TenantBindings } from "@/lib/types";

import db from "@/db";
import { hostAddresses, hosts, memberships } from "@/db/schema";
import { asHost, runAsHost } from "@/db/tenant-transaction";
import env from "@/env";
import { SITE_HEADER, subdomainFrom } from "@/lib/subdomain";

/**
 * Finding out whose site a request is for.
 *
 * Every route that acts for a host carries exactly one of these two, and
 * `tenant.test.ts` fails if one is missing:
 *
 *   withTenant  one transaction for the whole request. The ordinary choice.
 *   withHost    a transaction per step, for flows that call Safaricom or
 *               ImageKit between writes.
 *
 * Both run after the rate limit, so a refused request costs no query, and
 * before `requireMembershipRole`, which reads what they load.
 */

/**
 * The host at a subdomain, read on the OWNER connection.
 *
 * It has to bypass row-level security: the policy on `hosts` is
 * `id = app_current_host()`, and the id is what is not known yet. It is safe
 * because it returns one row, the one the request already named, and nothing
 * secret from it.
 */
async function findHost(subdomain: string): Promise<CurrentHost | undefined> {
  const [row] = await db
    .select({
      id: hosts.id,
      name: hosts.name,
      subdomain: hosts.subdomain,
      status: hosts.status,
      phone: hosts.phone,
      email: hosts.email,
    })
    .from(hosts)
    .where(eq(hosts.subdomain, subdomain))
    .limit(1);

  return row;
}

/** Where the host who used to be at this address is now, if there is one. */
async function movedTo(subdomain: string): Promise<string | undefined> {
  const [row] = await db
    .select({ subdomain: hosts.subdomain })
    .from(hostAddresses)
    .innerJoin(hosts, eq(hosts.id, hostAddresses.hostId))
    .where(eq(hostAddresses.subdomain, subdomain));

  return row?.subdomain;
}

/** The host this request is addressed to, or the answer that refuses it. */
async function hostAtThisAddress<E extends AtHostBindings>(c: Context<E>): Promise<CurrentHost | Response> {
  // The answer depends on this header, which a cache in between has to know, or
  // it would serve one host's homes on another's site.
  c.header("Vary", SITE_HEADER, { append: true });

  const address = c.req.header(SITE_HEADER) ?? c.req.header("host");
  const subdomain = subdomainFrom(address, env.ROOT_DOMAIN);
  const host = subdomain ? await findHost(subdomain) : undefined;

  if (subdomain && !host) {
    const now = await movedTo(subdomain);

    // Said rather than answered as if it were the new address: a session and a
    // bookmark both belong to one address, so the visitor has to go there.
    if (now) {
      return c.json(
        { message: "This site has moved to another address", subdomain: now },
        HttpStatusCodes.GONE,
      );
    }
  }

  if (!host) {
    return c.json(
      { message: "No host found for this address" },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (host.status === "suspended") {
    return c.json(
      { message: "This site is not available at the moment" },
      HttpStatusCodes.FORBIDDEN,
    );
  }

  return host;
}

/**
 * The person's active roles at the host the transaction is scoped to.
 *
 * Read under the policies, so a role held at another host is invisible here and
 * cannot be mistaken for one at this host. Signed out, or a guest, is no roles.
 */
async function membershipOf(tx: AppDb, user: AuthUser | null): Promise<HostMembership> {
  if (!user)
    return { roles: [] };

  const rows = await tx
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.userId, user.id), eq(memberships.isActive, true)));

  return { roles: rows.map(row => row.role) };
}

/** Internal signal: undo the transaction but keep the handler's response. */
class RollbackOnErrorStatus extends Error {}

/**
 * Scopes the whole request to one host's transaction, as `c.var.db`.
 *
 * A handler that answers 4xx or 5xx is rolled back, even though it returned
 * normally, so "the request failed" and "nothing was saved" are one statement.
 */
export const withTenant = createMiddleware<TenantBindings>(async (c, next) => {
  const host = await hostAtThisAddress(c);
  if (host instanceof Response)
    return host;

  const afterCommit: ((run: AsHost) => Promise<void>)[] = [];

  const committed = await runAsHost(host.id, async (tx) => {
    c.set("host", host);
    c.set("db", tx);
    c.set("afterCommit", work => void afterCommit.push(work));
    c.set("membership", await membershipOf(tx, c.var.user));

    await next();

    if (c.res.status >= 400)
      throw new RollbackOnErrorStatus();

    return true;
  }).catch((err) => {
    if (err instanceof RollbackOnErrorStatus)
      return false;
    throw err;
  });

  if (!committed)
    return;

  for (const work of afterCommit)
    await work(asHost(host.id));
});

/** Scopes each step to its own transaction, as `c.var.asHost`. */
export const withHost = createMiddleware<HostBindings>(async (c, next) => {
  const host = await hostAtThisAddress(c);
  if (host instanceof Response)
    return host;

  const run = asHost(host.id);

  c.set("host", host);
  c.set("asHost", run);
  c.set(
    "membership",
    c.var.user ? await run(tx => membershipOf(tx, c.var.user)) : { roles: [] },
  );

  await next();
});
