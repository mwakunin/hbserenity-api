import { z } from "@hono/zod-openapi";
import { and, asc, eq } from "drizzle-orm";

import type { HostStatus } from "@/db/schema";

import db from "@/db";
import { amenities, hostAddresses, hosts, memberships, user } from "@/db/schema";

import { STARTING_AMENITIES } from "./amenities";
import { trialEnd } from "./billing";
import { isUniqueViolation } from "./db-errors";
import { requireStillAdmin } from "./host-admins";
import { RESERVED_SUBDOMAINS } from "./subdomain";

/**
 * Opening a host's site, and moving it to another address.
 *
 * On the OWNER connection, because both decide which host an address leads to,
 * and `rentals_app` may not. Whoever calls these has already checked that the
 * person may do it.
 */

/**
 * How many sites one person can open. Those they were given access to do not
 * count, and the operator can open more for them.
 */
export const MAX_HOSTS_PER_PERSON = 3;

/**
 * How many addresses one host can have had, the present one included.
 *
 * An old address stays theirs for good, so without an end to it one host could
 * collect names that others would want.
 */
export const MAX_ADDRESSES_PER_HOST = 5;

/** A reserved name would be saved happily and never answer: see `subdomainFrom`. */
export const addressSchema = z.string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(63)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
    "Use letters, digits and hyphens, starting and ending with a letter or digit",
  )
  .refine(value => !RESERVED_SUBDOMAINS.has(value), "This address is reserved")
  .openapi({ example: "serenity" });

export interface NewHost {
  name: string;
  subdomain: string;
  phone?: string | null;
  email?: string | null;
  status: HostStatus;
}

/**
 * Opens a site with a starting list of amenities, and answers with its id.
 *
 * With `ownerId`, that person is made its first admin and held to the limit.
 * The operator leaves it out and gives somebody access afterwards.
 */
export async function openHost(
  details: NewHost,
  ownerId?: string,
): Promise<{ id: string } | "taken" | "too_many"> {
  try {
    return await db.transaction(async (tx) => {
      if (ownerId) {
        // Locked, or two requests at once would each count one site too few.
        await tx.select({ id: user.id }).from(user).where(eq(user.id, ownerId)).for("update");
        const theirs = await tx.$count(hosts, eq(hosts.openedBy, ownerId));

        if (theirs >= MAX_HOSTS_PER_PERSON)
          return "too_many";
      }

      const [host] = await tx.insert(hosts)
        .values({
          ...details,
          paidUntil: details.status === "trial" ? trialEnd() : null,
          openedBy: ownerId,
        })
        .returning({ id: hosts.id });

      await tx.insert(amenities).values(
        STARTING_AMENITIES.map(amenity => ({ ...amenity, hostId: host.id })),
      );

      if (ownerId)
        await tx.insert(memberships).values({ hostId: host.id, userId: ownerId, role: "admin" });

      return host;
    });
  }
  catch (err) {
    if (isUniqueViolation(err))
      return "taken";
    throw err;
  }
}

/**
 * Moves a host's site. Their old address keeps leading to it, and they can move
 * back: a name that was theirs is never another host's (`host_addresses`).
 *
 * With `adminId`, that person must still run the host and is held to the limit.
 * The operator leaves it out.
 */
export async function moveHost(
  hostId: string,
  subdomain: string,
  adminId?: string,
): Promise<"moved" | "taken" | "too_many" | "no_such_host"> {
  try {
    return await db.transaction(async (tx) => {
      const [host] = await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, hostId)).for("update");

      if (!host)
        return "no_such_host";

      if (adminId)
        await requireStillAdmin(tx, hostId, adminId);

      const theirs = await tx.select({ subdomain: hostAddresses.subdomain })
        .from(hostAddresses)
        .where(eq(hostAddresses.hostId, hostId));

      if (adminId && theirs.length >= MAX_ADDRESSES_PER_HOST && !theirs.some(row => row.subdomain === subdomain))
        return "too_many";

      await tx.update(hosts).set({ subdomain }).where(eq(hosts.id, hostId));
      return "moved";
    });
  }
  catch (err) {
    if (isUniqueViolation(err))
      return "taken";
    throw err;
  }
}

/** The sites somebody runs, so that they can find their way to one. */
export function hostsRunBy(userId: string) {
  return db.select({ name: hosts.name, subdomain: hosts.subdomain, status: hosts.status })
    .from(memberships)
    .innerJoin(hosts, eq(hosts.id, memberships.hostId))
    .where(and(eq(memberships.userId, userId), eq(memberships.isActive, true)))
    .orderBy(asc(hosts.name), asc(hosts.subdomain));
}
