import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";

import { hosts, memberships } from "@/db/schema";

/**
 * Refuses, unless this person still runs the host.
 *
 * `requireMembershipRole` goes by the membership read when the request began,
 * and a request can then wait: for Safaricom, for ImageKit, or for another
 * change to the same host. Somebody removed in the meantime could put
 * themselves back, or leave guests paying a number of their own. So a change
 * that would outlast their access asks again, in the transaction that makes it
 * and before anything else in it.
 *
 * Holds the host's row until that transaction ends, as removing somebody does
 * (routes/staff). One row for all of them, not the memberships: two admins
 * removing each other would each lock what the other needs and deadlock.
 *
 * Thrown rather than returned, so that no caller can forget to look.
 */
export async function requireStillAdmin(tx: AppDb, hostId: string, userId: string): Promise<void> {
  await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, hostId)).for("update");

  // A second statement on purpose: one that had waited for the lock would still
  // see what was there before it. The host is named because the owner
  // connection, which `moveHost` is on, sees every host's memberships.
  const [membership] = await tx.select({ id: memberships.id })
    .from(memberships)
    .where(and(
      eq(memberships.hostId, hostId),
      eq(memberships.userId, userId),
      eq(memberships.role, "admin"),
      eq(memberships.isActive, true),
    ))
    .limit(1);

  if (!membership) {
    throw new HTTPException(HttpStatusCodes.FORBIDDEN, {
      res: Response.json(
        { message: HttpStatusPhrases.FORBIDDEN },
        { status: HttpStatusCodes.FORBIDDEN },
      ),
    });
  }
}
